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
import path from "path";

import { CLIENT_ID, MOESIF_API_BASE, MOESIF_APPLICATION_ID } from "./config.js";
import { idsOf, loadIdentities } from "./identities.js";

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

// The registry component of this server: it knows its own client ID (CLIENT_ID), so the
// registry needs no entry for it.
const SERVER_COMPONENT = "backend-server";
const PROFILE_TYPES = { agent: "agent", app: "app" };

/**
 * The agents' and apps' profiles, from the identity registry (identities.json and
 * identities.local.json at the repository root): one per IS agent ID and client ID, named as
 * the registry names the component, with user_type "agent" or "app". This server adds its own
 * client ID to its component. On a local demo, the agent IDs the Python agents registered at
 * their start (.demo-logs/actor-names.json, UUID-shaped keys only) fill in what the registry
 * does not list.
 */
export function registryProfiles(rootDir, warn = () => {}) {
  const profiles = new Map();
  const components = loadIdentities(rootDir, warn);
  for (const [key, component] of Object.entries(components)) {
    const userType = PROFILE_TYPES[component.kind];
    if (!userType || typeof component.name !== "string" || !component.name) {
      continue;
    }
    const ids = idsOf(component);
    if (key === SERVER_COMPONENT && CLIENT_ID) {
      ids.push(CLIENT_ID);
    }
    for (const id of ids) {
      profiles.set(id, { user_id: id, metadata: { name: component.name, user_type: userType } });
    }
  }
  try {
    const registered = JSON.parse(fs.readFileSync(path.join(rootDir, ".demo-logs", "actor-names.json"), "utf8"));
    for (const [id, name] of Object.entries(registered || {})) {
      if (UUID.test(id) && typeof name === "string" && !profiles.has(id)) {
        profiles.set(id, { user_id: id, metadata: { name, user_type: "agent" } });
      }
    }
  } catch {
    // No agent has run here yet, or not a local demo.
  }
  return [...profiles.values()];
}

// Settings the registry replaced on 2026-12-20. Still set means someone expects them to work.
const RETIRED_SETTINGS = ["MOESIF_AGENT_PROFILES", "MOESIF_SERVER_NAME"];

/** Sends the agents' and apps' profiles, once at startup. Never throws. */
export async function syncAgents(rootDir, logger) {
  for (const name of RETIRED_SETTINGS.filter((n) => process.env[n])) {
    logger.warn(`moesif: ${name} is no longer read; name agents and apps in identities.json / identities.local.json instead (see "Naming your agents and apps" in README.md)`);
  }
  if (!moesifEnabled()) {
    logger.info("moesif: MOESIF_APPLICATION_ID not set, user profiles are not sent");
    return;
  }
  const profiles = registryProfiles(rootDir, (message) => logger.warn(`moesif: identity registry ${message}`));
  if (profiles.length === 0) {
    logger.info("moesif: no agent or app IDs in identities.json / identities.local.json, no profiles sent");
    return;
  }
  try {
    await sendProfiles(profiles);
    logger.info({ profiles: profiles.map((p) => p.metadata.name) }, "moesif: agent and app profiles updated");
  } catch (error) {
    logger.warn({ status: error.response?.status, message: error.message }, "moesif: could not update the agent and app profiles");
  }
}
