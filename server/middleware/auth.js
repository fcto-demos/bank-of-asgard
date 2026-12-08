/**
 * Copyright (c) 2025, WSO2 LLC. (https://www.wso2.com).
 *
 * WSO2 LLC. licenses this file to you under the Apache License,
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

import axios from "axios";
import { agent, CLIENT_ID, CLIENT_SECRET, IDP_BASE_URL, TOKEN_ENDPOINT } from "../config.js";

// Client-credentials tokens, one per scope set: each caller gets only the scopes it needs, so a
// token sent to one service can't be replayed against another API (e.g. a transactions-api
// token can't call SCIM).
/** @type {Record<string, { access_token: string, scope: string, expires_at: number }>} */
const tokenCache = {};

// Renew a little before expiry, so a token never expires in flight.
const EXPIRY_MARGIN_SECONDS = 30;

/**
 * The root-organization admin APIs this server calls, and nothing more:
 * - SCIM users: create (signup), delete (close account)
 * - SCIM roles: find a role, add a user to it (signup roles)
 * - organizations: list and read the businesses, update their registration number. The bank
 *   creates businesses in the console: this server never creates or deletes one.
 */
export const ADMIN_SCOPES =
  "internal_user_mgt_create internal_user_mgt_delete " +
  "internal_role_mgt_view internal_role_mgt_users_update " +
  "internal_organization_view internal_organization_update";

/** Sharing a new business customer into the business they registered for (POST /users/share). */
export const SHARING_SCOPES = "internal_user_share";

/**
 * The APIs this server calls inside a business organization (organization_switch token):
 * find a user, find a role, add or move a user between roles.
 */
export const ORG_SCOPES = "internal_org_user_mgt_list internal_org_role_mgt_view internal_org_role_mgt_update";

/** transactions-api's admin endpoints (/admin/provision, /admin/transactions), and nothing else. */
export const PROVISIONING_SCOPES = "admin_provision";

// In-memory storage for organization token data
let orgTokenCache = {};

export const getAuthHeader = () => {
  const authString = `${CLIENT_ID}:${CLIENT_SECRET}`;
  return "Basic " + Buffer.from(authString).toString("base64");
};

/**
 * A client-credentials token for the given scopes, cached until shortly before it expires.
 * @param {string} [scope] Space-separated scopes; the SCIM/organization admin scopes by default.
 * @returns {Promise<string>}
 */
export const getAccessToken = async (scope = ADMIN_SCOPES) => {
  const currentTime = Math.floor(Date.now() / 1000);
  const cached = tokenCache[scope];
  if (cached && currentTime < cached.expires_at) {
    return cached.access_token;
  }

  try {
    const response = await axios.post(
      TOKEN_ENDPOINT,
      new URLSearchParams({ grant_type: "client_credentials", scope }).toString(),
      {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: getAuthHeader(),
        },
        httpsAgent: agent, // Attach the custom agent
      }
    );

    const issuedAt = Math.floor(Date.now() / 1000);
    tokenCache[scope] = {
      access_token: response.data.access_token,
      scope: response.data.scope,
      expires_at: issuedAt + response.data.expires_in - EXPIRY_MARGIN_SECONDS,
    };
    console.log(`[getAccessToken] New token, granted scopes: ${response.data.scope}`);
    return response.data.access_token;
  } catch (error) {
    // Never log the error object itself: it carries the request, including the Basic
    // Authorization header (this app's client secret).
    console.log(
      `Error fetching token: HTTP ${error.response?.status ?? "no response"}`,
      error.response?.data?.error ?? error.message
    );
    throw new Error("Failed to get access token");
  }
};

/** A token for transactions-api's admin endpoints only (`admin_provision`). */
export const getProvisioningToken = () => getAccessToken(PROVISIONING_SCOPES);

export const getSharingToken = () => getAccessToken(SHARING_SCOPES);

export const getOrganizationToken = async (switchingOrganizationId) => {

  // TODO: Consider periodic expired token cleanup: clean token after the sign up
  const currentTime = Math.floor(Date.now() / 1000);
  if (
    orgTokenCache[switchingOrganizationId] &&
    orgTokenCache[switchingOrganizationId].access_token &&
    orgTokenCache[switchingOrganizationId].expires_at &&
    currentTime < orgTokenCache[switchingOrganizationId].expires_at
  ) {
    console.log(
      `Using cached token for org ${switchingOrganizationId}. Expires in ${
        orgTokenCache[switchingOrganizationId].expires_at - currentTime
      } seconds.`
    );
    return orgTokenCache[switchingOrganizationId].access_token;
  }

  try {
    const rootToken = await getAccessToken();

    console.log(`Fetching new switch token for organization ${switchingOrganizationId}... `);

    const params = new URLSearchParams();
    params.append("grant_type", "organization_switch");
    params.append("token", rootToken);
    params.append("switching_organization", switchingOrganizationId);
    params.append("scope", ORG_SCOPES);

    const response = await axios.post(
      TOKEN_ENDPOINT,
      params.toString(),
      {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: getAuthHeader(),
        },
        httpsAgent: agent,
      }
    );

    const expiresIn = response.data.expires_in; // in seconds
    const issuedAt = Math.floor(Date.now() / 1000);

    orgTokenCache[switchingOrganizationId] = {
      access_token: response.data.access_token,
      expires_at: issuedAt + expiresIn,
    };

    console.log(
      `New token cached for org ${switchingOrganizationId}. Expires at ${new Date(
        orgTokenCache[switchingOrganizationId].expires_at * 1000
      ).toISOString()}`
    );

      return response.data.access_token;
  } catch (error) {
    // Never log the error object: its request carries the Basic Authorization header (client
    // secret) and, in the body, the admin token being switched.
    console.log(
      `Error fetching organization token: HTTP ${error.response?.status ?? "no response"}`,
      error.response?.data?.error ?? error.message
    );
    throw new Error("Failed to get organization token");
  }
};

function unauthorized(res, code, desc) {
  res.set(
    'WWW-Authenticate',
    `Bearer realm="api", error="${code}", error_description="${desc}"`
  );
  return res.status(401).json({ error: desc });
}

/**
 * Requires a valid access token from the bank's web app, and identifies its user.
 *
 * The token is opaque, so it is resolved with the identity provider's userinfo endpoint:
 * expired, revoked or logged-out tokens (SSO-session binding) are refused at once. Sets
 * `req.token` and `req.user = { sub }`. Routes that act on a resource must still check that
 * `req.user.sub` may act on it.
 */
export async function requireBearer(req, res, next) {
  const auth = req.get('authorization'); // case-insensitive
  if (!auth) {
    return unauthorized(res, 'invalid_request', 'Missing Authorization header');
  }

  const parts = auth.trim().split(/\s+/);
  if (parts.length !== 2 || !/^Bearer$/i.test(parts[0])) {
    return unauthorized(res, 'invalid_request', 'Malformed Authorization header');
  }

  try {
    const userInfo = await axios.get(`${IDP_BASE_URL}/oauth2/userinfo`, {
      headers: { Authorization: `Bearer ${parts[1]}` },
      httpsAgent: agent,
      timeout: 10000,
    });
    const sub = userInfo.data?.sub;
    if (typeof sub !== 'string' || sub === '') {
      return unauthorized(res, 'invalid_token', 'The token does not identify a user');
    }
    req.token = parts[1];
    req.user = { sub };
    next();
  } catch (error) {
    if (error.response?.status === 401 || error.response?.status === 403) {
      return unauthorized(res, 'invalid_token', 'The token is invalid or expired');
    }
    // The identity provider could not be reached: not the caller's fault.
    return res.status(503).json({ error: 'Could not verify the token' });
  }
}
