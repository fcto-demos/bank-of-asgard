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
import { getAccessToken, getOrganizationToken, getSharingToken } from "../middleware/auth.js";
import { agent, IDP_BASE_URL } from "../config.js";

/** The role that manages a business: its users, identity providers and registration number. */
export const BUSINESS_ADMIN_ROLE = "Business Administrator";

/** The role a customer gets when they register for a business. */
export const BUSINESS_JOIN_ROLE = "Member";

// The business roles, most privileged first: a user's role in a business is the first they hold.
const BUSINESS_ROLES = [BUSINESS_ADMIN_ROLE, "Manager", "Auditor", "Member"];

/** The caller may not act on this organization. */
export class ForbiddenError extends Error {}

// A SCIM filter value, quoted. Values with a quote or backslash are refused rather than escaped.
const scimString = (value) => {
  if (typeof value !== "string" || !value || /["\\]/.test(value)) {
    throw new ForbiddenError("Invalid name");
  }
  return `"${value}"`;
};

/**
 * The active business organizations, created by the bank in the console.
 *
 * @returns {Promise<Array<{id: string, name: string}>>}
 */
export async function listBusinesses() {
  const token = await getAccessToken();
  const response = await axios.get(`${IDP_BASE_URL}/api/server/v1/organizations`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    params: { limit: 100 },
    httpsAgent: agent,
  });
  return (response.data.organizations || [])
    .filter((org) => !org.status || org.status === "ACTIVE")
    .map((org) => ({ id: org.id, name: org.name }));
}

/**
 * Shares a root user with a business, with one of the business roles. IS copies the user into
 * the business in the background (POST /users/share answers 202); see waitForUserInOrganization.
 */
export async function shareUserWithBusiness(userId, organizationId, roleName) {
  // The roles are root organization roles shared into each business, so their audience is the
  // root organization: read it from the role rather than configuring the root's name.
  const adminToken = await getAccessToken();
  const roles = await axios.get(`${IDP_BASE_URL}/scim2/v2/Roles`, {
    headers: { Authorization: `Bearer ${adminToken}`, Accept: "application/json" },
    params: { filter: `displayName eq ${roleName}` },
    httpsAgent: agent,
  });
  const audience = (roles.data.Resources || [])[0]?.audience;
  if (!audience?.display || !audience?.type) {
    throw new Error(`Role '${roleName}' not found`);
  }

  const token = await getSharingToken();
  await axios.post(
    `${IDP_BASE_URL}/api/server/v1/users/share`,
    {
      userCriteria: { userIds: [userId] },
      organizations: [{
        orgId: organizationId,
        policy: "SELECTED_ORG_ONLY",
        roles: [{ displayName: roleName, audience: { display: audience.display, type: audience.type } }],
      }],
    },
    { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, httpsAgent: agent }
  );
}

/**
 * A user's copy inside a business, with its business roles, or null.
 *
 * @returns {Promise<{id: string, roles: string[]} | null>}
 */
async function findUserInOrganization(organizationId, username) {
  const token = await getOrganizationToken(organizationId);
  const response = await axios.get(`${IDP_BASE_URL}/o/scim2/Users`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    params: { filter: `userName eq ${scimString(username)}`, attributes: "userName,roles" },
    httpsAgent: agent,
  });
  const user = (response.data.Resources || [])[0];
  return user ? { id: user.id, roles: (user.roles || []).map((role) => role.display) } : null;
}

/** Waits until IS has copied a shared user into the business (usually within a second or two). */
export async function waitForUserInOrganization(organizationId, username, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const user = await findUserInOrganization(organizationId, username);
    if (user) return user;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("The user was not added to the business in time");
}

/**
 * The caller's username, from their own token (SCIM2 /Me).
 *
 * @param {string} userToken The caller's access token
 */
export async function getCallerUsername(userToken) {
  const me = await axios.get(`${IDP_BASE_URL}/scim2/Me`, {
    headers: { Authorization: `Bearer ${userToken}`, Accept: "application/scim+json" },
    params: { attributes: "userName" },
    httpsAgent: agent,
  });
  if (!me.data?.userName) throw new Error("Could not resolve the username");
  return me.data.userName;
}

/**
 * The caller's role in a business: the most privileged business role they hold there, or null
 * when they are not in the business or hold none of its roles (for example while an access
 * request is pending).
 *
 * @param {string} organizationId
 * @param {string} userToken The caller's access token
 * @returns {Promise<string | null>}
 * @throws {ForbiddenError} For a malformed or unknown organization
 */
export async function getBusinessRole(organizationId, userToken) {
  if (typeof organizationId !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(organizationId)) {
    throw new ForbiddenError("Not your business");
  }
  const username = await getCallerUsername(userToken);
  let user;
  try {
    user = await findUserInOrganization(organizationId, username);
  } catch (error) {
    // The organization switch fails for an unknown organization.
    if (error.response?.status === 400 || error.response?.status === 404) throw new ForbiddenError("Not your business");
    throw error;
  }
  if (!user) return null;
  return BUSINESS_ROLES.find((role) => user.roles.includes(role)) ?? null;
}

/**
 * Allows an action on a business only for its administrators: members of the business's
 * Business Administrator role. The caller is identified by their own token, never by a claim.
 *
 * @throws {ForbiddenError} Otherwise, including an unknown organization
 */
export async function assertBusinessAdmin(organizationId, userToken) {
  if (await getBusinessRole(organizationId, userToken) !== BUSINESS_ADMIN_ROLE) {
    throw new ForbiddenError("Not an administrator of this business");
  }
}

/** A business organization's details, including its attributes. */
export async function getOrganization(organizationId) {
  const token = await getAccessToken();
  const response = await axios.get(`${IDP_BASE_URL}/api/server/v1/organizations/${organizationId}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    httpsAgent: agent,
  });
  return response.data;
}

export async function getRoleIdByName(roleName) {

  const token = await getAccessToken();
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  const { sub, act, scope, scp } = payload;
  console.log(`[getRoleIdByName] Token sub: ${sub}, act: ${JSON.stringify(act)}, scope: ${scope || JSON.stringify(scp)}`);
  const response = await axios.get(
    `${IDP_BASE_URL}/scim2/v2/Roles`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      params: {
        filter: `displayName eq ${roleName}`,
      },
      httpsAgent: agent,
    }
  );
  const resources = response.data.Resources || [];
  if (resources.length === 0) {
    throw new Error(`Role '${roleName}' not found`);
  }
  return resources[0].id;
}

export async function assignUserToOrgRole(organizationId, userId, roleName) {

  const token = await getOrganizationToken(organizationId);
  const rolesResponse = await axios.get(
    `${IDP_BASE_URL}/o/scim2/v2/Roles`,
    {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      params: { filter: `displayName eq ${roleName}` },
      httpsAgent: agent,
    }
  );
  const resources = rolesResponse.data.Resources || [];
  if (resources.length === 0) throw new Error(`Role '${roleName}' not found in organization`);
  const roleId = resources[0].id;

  await axios.patch(
    `${IDP_BASE_URL}/o/scim2/v2/Roles/${roleId}`,
    { Operations: [{ op: "add", path: "users", value: [{ value: userId }] }] },
    {
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      httpsAgent: agent,
    }
  );
}

export async function changeUserOrgRole(organizationId, userId, oldRoleName, newRoleName) {

  const token = await getOrganizationToken(organizationId);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" };

  const getRoleId = async (roleName) => {
    const res = await axios.get(`${IDP_BASE_URL}/o/scim2/v2/Roles`, {
      headers,
      params: { filter: `displayName eq ${roleName}` },
      httpsAgent: agent,
    });
    return (res.data.Resources || [])[0]?.id || null;
  };

  const [oldRoleId, newRoleId] = await Promise.all([
    oldRoleName ? getRoleId(oldRoleName) : Promise.resolve(null),
    getRoleId(newRoleName),
  ]);

  if (!newRoleId) throw new Error(`Role '${newRoleName}' not found in organization`);

  if (oldRoleId) {
    await axios.patch(
      `${IDP_BASE_URL}/o/scim2/v2/Roles/${oldRoleId}`,
      { Operations: [{ op: "remove", path: `users[value eq "${userId}"]` }] },
      { headers, httpsAgent: agent }
    );
  }

  await axios.patch(
    `${IDP_BASE_URL}/o/scim2/v2/Roles/${newRoleId}`,
    { Operations: [{ op: "add", path: "users", value: [{ value: userId }] }] },
    { headers, httpsAgent: agent }
  );
}

export async function addUserToRole(roleId, userId) {

  const token = await getAccessToken();
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  const { sub, act, scope, scp } = payload;
  console.log(`[addUserToRole] Token sub: ${sub}, act: ${JSON.stringify(act)}, scope: ${scope || JSON.stringify(scp)}`);
  const response = await axios.patch(
    `${IDP_BASE_URL}/scim2/v2/Roles/${roleId}`,
    {
      Operations: [
        {
          op: "add",
          path: "users",
          value: [{ value: userId }],
        },
      ],
    },
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      httpsAgent: agent,
    }
  );
  return response.data;
}

/** A business's organization ID, by its exact name. */
export async function getOrganizationId(organizationName) {
  const business = (await listBusinesses()).find((org) => org.name === organizationName);
  if (!business) {
    throw new ForbiddenError("Business not found");
  }
  return business.id;
}
