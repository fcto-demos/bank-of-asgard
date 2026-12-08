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

const CUSTOM_SCHEMA = "urn:scim:schemas:extension:custom:User";

/** A SCIM multi-valued attribute entry is a plain string or an object with `value`. */
const firstValue = (/** @type {any} */ list) => {
  const first = Array.isArray(list) ? list[0] : undefined;
  return typeof first === "string" ? first : first?.value ?? "";
};

/**
 * The bits of the signed-in user's profile (from the SDK's `useUser().profile`) that the
 * header and user menu show. Every field may be missing while the profile loads.
 *
 * @param {any} profile
 */
export const describeProfile = (profile) => {
  const custom = profile?.[CUSTOM_SCHEMA] ?? {};
  const givenName = profile?.name?.givenName || profile?.givenName || "";
  const familyName = profile?.name?.familyName || profile?.familyName || "";
  const userName = String(profile?.userName || profile?.username || "");
  const displayName = [givenName, familyName].filter(Boolean).join(" ") || userName.split("/").pop() || "";
  const initials = ((givenName[0] || "") + (familyName[0] || "")).toUpperCase()
    || displayName.slice(0, 2).toUpperCase();

  return {
    givenName,
    displayName,
    initials,
    email: firstValue(profile?.emails) || profile?.email || "",
    accountType: custom.accountType || profile?.accountType || "",
    businessName: custom.businessName || profile?.businessName || "",
    role: profile?.roles?.[0]?.display || "",
  };
};
