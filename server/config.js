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

import dotenv from "dotenv";
import https from "https";

dotenv.config();

export const PORT = process.env.PORT || 3002;
export const HOST = process.env.HOST || "localhost";
export const IDP_BASE_URL = process.env.IDP_BASE_URL;
export const CLIENT_ID = process.env.SERVER_APP_CLIENT_ID;
export const CLIENT_SECRET = process.env.SERVER_APP_CLIENT_SECRET;
export const TOKEN_ENDPOINT = process.env.IDP_TOKEN_ENDPOINT || `${process.env.IDP_BASE_URL}/oauth2/token`;
export const GEO_API_KEY = process.env.GEO_API_KEY;
export const IDP_BASE_URL_SCIM2 = IDP_BASE_URL + "/scim2";
export const VITE_REACT_APP_CLIENT_BASE_URL =
  process.env.VITE_REACT_APP_CLIENT_BASE_URL;
export const USER_STORE_NAME = process.env.USER_STORE_NAME || "PRIMARY";
export const TRANSACTIONS_ROLE_NAME = process.env.TRANSACTIONS_ROLE_NAME || "Read_Transactions";
// Role granting file_tax_return for the Tax Agent (BOA-Tax audience), also assigned on
// signup. Set it to an empty string to skip it, e.g. when the tax demo isn't set up.
export const TAXPAYER_ROLE_NAME = process.env.TAXPAYER_ROLE_NAME ?? "taxpayer";
export const TRANSACTIONS_API_URL = process.env.TRANSACTIONS_API_URL || "http://localhost:8010";
// Moesif user profiles (moesif.js): the collector Application Id of the Moesif app the
// gateways publish to. Unset: no profiles are sent.
export const MOESIF_APPLICATION_ID = (process.env.MOESIF_APPLICATION_ID || "").trim();
export const MOESIF_API_BASE = (process.env.MOESIF_API_BASE || "https://api.moesif.net").replace(/\/+$/, "");
// "<agent id>=<name>,..." — the agents' own ids (the sub of their tokens) and display names.
export const MOESIF_AGENT_PROFILES = process.env.MOESIF_AGENT_PROFILES || "";
// The name of this server's own profile (user_type "app"), keyed by its client id: its
// client-credentials calls (e.g. to the transactions API) are recorded under that id.
export const MOESIF_SERVER_NAME = (process.env.MOESIF_SERVER_NAME || "BOA Backend").trim();
// Express "trust proxy" setting — set to 1 when running behind a single load balancer so
// rate limiting sees the real client IP. Unset = don't trust X-Forwarded-For.
const trustProxy = (process.env.TRUST_PROXY || "").trim();
export const TRUST_PROXY = /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy || undefined;

// IDP certificate checks are off by default so a self-signed local IS works out of the
// box. Set SSL_VERIFY=true when the IDP has a real certificate (e.g. a public deployment),
// so the client secret sent to its token endpoint can't be intercepted.
export const agent = new https.Agent({
  rejectUnauthorized: process.env.SSL_VERIFY === "true",
});
