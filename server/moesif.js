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

// Moesif user profiles, so the gateway's analytics show who a user_id is. The gateways
// record each call's user_id as the token's `sub`: a bank customer's IS user id, or an
// agent's own id when it calls alone. Moesif joins events to profiles by user_id, so a
// profile keyed by the same id turns a UUID into a name in every Moesif view.
//
// Only what the dashboards need is sent: name, country, team and account type. No email,
// phone, address or date of birth. Nothing is sent unless MOESIF_APPLICATION_ID is set,
// and a failure is logged, never passed on: analytics must not break a sign-in.

import axios from "axios";
import fs from "fs";

import { CLIENT_ID, MOESIF_AGENT_PROFILES, MOESIF_API_BASE, MOESIF_APPLICATION_ID, MOESIF_SERVER_NAME } from "./config.js";

const CUSTOM_SCHEMA = "urn:scim:schemas:extension:custom:User";
const WSO2_SCHEMA = "urn:scim:wso2:schema";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The Application Id goes in every request: https only.
export const moesifEnabled = () => Boolean(MOESIF_APPLICATION_ID) && MOESIF_API_BASE.startsWith("https://");

async function sendProfiles(profiles) {
  // The collector API: one call for one profile, /batch for several.
  const batch = profiles.length > 1;
  await axios.post(`${MOESIF_API_BASE}/v1/users${batch ? "/batch" : ""}`, batch ? profiles : profiles[0], {
    headers: { "X-Moesif-Application-Id": MOESIF_APPLICATION_ID, "Content-Type": "application/json" },
    timeout: 10000,
  });
}

/** The Moesif profile of a bank customer, from their SCIM /Me resource. */
export function customerProfile(user) {
  const custom = user[CUSTOM_SCHEMA] || {};
  const wso2 = user[WSO2_SCHEMA] || {};
  const firstName = user.name?.givenName;
  const lastName = user.name?.familyName;
  const metadata = {
    name: [firstName, lastName].filter(Boolean).join(" ") || undefined,
    first_name: firstName,
    last_name: lastName,
    country: wso2.country,
    team: custom.team,
    account_type: custom.accountType,
    user_type: "customer",
  };
  return { user_id: user.id, metadata: JSON.parse(JSON.stringify(metadata)) }; // drops undefined
}

/** Sends a customer's profile. Never throws. */
export async function syncCustomer(user, logger) {
  if (!moesifEnabled() || !user?.id) {
    return;
  }
  try {
    await sendProfiles([customerProfile(user)]);
    logger.info({ userId: user.id }, "moesif: user profile updated");
  } catch (error) {
    logger.warn({ userId: user.id, status: error.response?.status, message: error.message },
      "moesif: could not update the user profile");
  }
}

/**
 * The agents' profiles: MOESIF_AGENT_PROFILES ("<agent id>=<name>,..."), plus, on a local
 * demo, the agent ids the agents registered in .demo-logs/actor-names.json (only the
 * UUID-shaped keys: the others are service names, not ids a gateway sees).
 */
export function agentProfiles(actorNamesPath) {
  const names = new Map();
  try {
    const registered = JSON.parse(fs.readFileSync(actorNamesPath, "utf8"));
    for (const [id, name] of Object.entries(registered || {})) {
      if (UUID.test(id) && typeof name === "string") {
        names.set(id, name);
      }
    }
  } catch {
    // No agent has run here yet, or not a local demo.
  }
  for (const entry of MOESIF_AGENT_PROFILES.split(",")) {
    const at = entry.indexOf("=");
    if (at > 0) {
      names.set(entry.slice(0, at).trim(), entry.slice(at + 1).trim());
    }
  }
  return [...names].map(([id, name]) => ({ user_id: id, metadata: { name, user_type: "agent" } }));
}

/**
 * This server's own profile: its client-credentials calls carry its client id as user_id.
 * user_type "app" tells the dashboards it is a client calling on its own, not an agent or a
 * person.
 */
export function serverProfile() {
  return CLIENT_ID && MOESIF_SERVER_NAME
    ? [{ user_id: CLIENT_ID, metadata: { name: MOESIF_SERVER_NAME, user_type: "app" } }]
    : [];
}

/** Sends the agents' profiles and this server's own, once at startup. Never throws. */
export async function syncAgents(actorNamesPath, logger) {
  if (!moesifEnabled()) {
    logger.info("moesif: MOESIF_APPLICATION_ID not set, user profiles are not sent");
    return;
  }
  const agents = agentProfiles(actorNamesPath);
  if (agents.length === 0) {
    logger.info("moesif: no agent ids known (MOESIF_AGENT_PROFILES), no agent profiles sent");
  }
  const profiles = [...agents, ...serverProfile()];
  if (profiles.length === 0) {
    return;
  }
  try {
    await sendProfiles(profiles);
    logger.info({ profiles: profiles.map((p) => p.metadata.name) }, "moesif: agent and app profiles updated");
  } catch (error) {
    logger.warn({ status: error.response?.status, message: error.message }, "moesif: could not update the agent and app profiles");
  }
}
