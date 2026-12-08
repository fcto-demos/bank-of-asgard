/**
 * Copyright (c) 2026, Choreo Labs LLC.
 *
 * Choreo Labs LLC licenses this file to you under the Apache License,
 * Version 2.0 (the "License"); you may not use this file except
 * in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied. See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

/**
 * @typedef {object} DigestStatusCopy
 * @property {string} label Short status, for a chip or the user menu.
 * @property {string} text One sentence for the dashboard card.
 * @property {string} button The card's call to action.
 * @property {"ok" | "neutral" | "warning" | "danger"} tone
 */

/**
 * What the app says about the Daily spending digest, by subscription status.
 * @type {Record<string, DigestStatusCopy>}
 */
export const DIGEST_STATUS = {
  active: { label: "Active", text: "", button: "Open your digests", tone: "ok" },
  paused: { label: "Paused", text: "Paused: no digests until you resume it.", button: "Manage", tone: "neutral" },
  pending_consent: {
    label: "Finish setup",
    text: "Waiting for your consent to read your spending summary.",
    button: "Finish setup",
    tone: "warning",
  },
  needs_reconsent: {
    label: "Access expired",
    text: "Access expired: the agent can no longer read your spending summary, so your digests have stopped.",
    button: "Renew access",
    tone: "danger",
  },
};

/** @type {DigestStatusCopy} */
export const DIGEST_NOT_SET_UP = {
  label: "Not set up",
  text: "An agent that summarises your last 7 days of spending, by category, every day.",
  button: "Set up your digest",
  tone: "neutral",
};

/** Foreground and background CSS colours for each tone (variables from app-theme.scss). */
export const DIGEST_TONE_COLORS = {
  ok: { color: "var(--boa-ok)", bg: "var(--boa-ok-bg)" },
  neutral: { color: "var(--boa-muted)", bg: "var(--boa-gold-soft)" },
  warning: { color: "var(--boa-gold)", bg: "var(--boa-gold-soft)" },
  danger: { color: "var(--boa-danger)", bg: "var(--boa-danger-bg)" },
};

/**
 * @param {{ status: string } | null | undefined} subscription
 * @returns {DigestStatusCopy}
 */
export const describeDigest = (subscription) =>
  (subscription && DIGEST_STATUS[subscription.status]) || DIGEST_NOT_SET_UP;
