/**
 * Calls to the Daily Spending Digest agent (durable-digest-agent/, Ballerina).
 *
 * Every call carries the customer's own access token from this app. The agent takes the
 * customer from the token's `sub`, never from the request, so these calls can only ever read
 * or change the signed-in customer's own subscription.
 */

import { environmentConfig } from "../util/environment-util";

const BASE = `${environmentConfig.DIGEST_AGENT_URL}/digest-agent`;

/** The digest agent's origin: the only origin whose consent-popup messages are trusted. */
export const DIGEST_AGENT_ORIGIN = new URL(environmentConfig.DIGEST_AGENT_URL).origin;

/**
 * @typedef {{ status: string, runTime: string, timeZone: string, createdVia: string,
 *   lastRunAt: string | null, lastRunStatus: string | null, createdAt: string }} Subscription
 * @typedef {{ category: string, total: number, count: number }} CategorySpend
 * @typedef {{ digestId: string, createdAt: string, periodStart: string, periodEnd: string,
 *   currency: string, total: number, transactionCount: number, categories: CategorySpend[],
 *   narrative: string | null, status: string }} Digest
 * @typedef {{ outcome: string, digest: Digest | null }} RunNowResult
 */

/** An error carrying the HTTP status, so callers can tell "not found" or "too many" apart. */
export class DigestApiError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   */
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {string} token
 * @param {string} path
 * @param {RequestInit} [init]
 * @returns {Promise<any>}
 */
const call = async (token, path, init = {}) => {
  const response = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (!response.ok) {
    let message = `The digest agent answered ${response.status}`;
    try {
      const body = await response.json();
      if (body && typeof body.message === "string") message = body.message;
    } catch {
      // no JSON body
    }
    throw new DigestApiError(message, response.status);
  }
  return response.status === 204 ? null : response.json();
};

/**
 * @param {string} token
 * @returns {Promise<Subscription | null>} The subscription, or null when there is none
 */
export const getSubscription = async (token) => {
  try {
    return await call(token, "/subscription");
  } catch (error) {
    if (error instanceof DigestApiError && error.status === 404) return null;
    throw error;
  }
};

/**
 * Asks for the digest (or renews consent). Returns the consent URL to open.
 * @param {string} token
 * @param {string} runTime  HH:MM
 * @param {string} timeZone IANA time zone
 * @returns {Promise<{ authorizeUrl: string, status: string }>}
 */
export const subscribe = (token, runTime, timeZone) =>
  call(token, "/subscription", { method: "POST", body: JSON.stringify({ runTime, timeZone }) });

/**
 * @param {string} token
 * @param {{ runTime?: string, timeZone?: string, paused?: boolean }} update
 * @returns {Promise<Subscription>}
 */
export const updateSubscription = (token, update) =>
  call(token, "/subscription", { method: "PATCH", body: JSON.stringify(update) });

/**
 * Stops the digest and revokes the agent's access.
 * @param {string} token
 * @returns {Promise<null>}
 */
export const unsubscribe = (token) => call(token, "/subscription", { method: "DELETE" });

/**
 * @param {string} token
 * @returns {Promise<RunNowResult>}
 */
export const runNow = (token) => call(token, "/subscription/run", { method: "POST" });

/**
 * @param {string} token
 * @returns {Promise<Digest[]>}
 */
export const getDigests = (token) => call(token, "/digests");
