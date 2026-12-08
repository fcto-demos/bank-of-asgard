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

import { useEffect, useState } from "react";
import { useAsgardeo } from "@asgardeo/react";
import { environmentConfig } from "../util/environment-util";

/**
 * @typedef {object} BusinessAccess
 * @property {string} organizationId The business's organization, "" when unknown.
 * @property {string | null | undefined} businessRole The customer's role in it from the
 *   server: `null` when they have none there yet, `undefined` while it loads.
 */

/**
 * One lookup per business per page load: the business dashboard and the user menu both ask.
 * A failed lookup resolves to `null` and is dropped from the map, so the next attempt asks again.
 * @type {Map<string, Promise<{ organizationId: string, businessRole: string | null } | null>>}
 */
const lookups = new Map();

// Retries after a failed lookup, in milliseconds; after the last one the role is reported as none.
const RETRY_DELAYS = [2000, 4000, 8000];

/**
 * Finds the customer's business organization and their role in it.
 * @param {string} businessName
 * @returns {BusinessAccess}
 */
const useBusinessAccess = (businessName) => {
  const { isSignedIn, http } = useAsgardeo();
  const [access, setAccess] = useState(
    /** @type {BusinessAccess} */ ({ organizationId: "", businessRole: undefined })
  );
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!isSignedIn || !businessName) return;

    let lookup = lookups.get(businessName);
    if (!lookup) {
      lookup = http.request({
        method: "GET",
        url: `${environmentConfig.API_SERVICE_URL}/organization-id?businessName=${encodeURIComponent(businessName)}`,
      })
        .then((response) => {
          const data = typeof response.data === "string" ? JSON.parse(response.data) : response.data;
          return data?.organizationId
            ? { organizationId: String(data.organizationId), businessRole: data.role ?? null }
            : { organizationId: "", businessRole: null };
        })
        .catch(() => {
          lookups.delete(businessName);
          return null;
        });
      lookups.set(businessName, lookup);
    }

    let cancelled = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let retry;
    lookup.then((result) => {
      if (cancelled) return;
      if (result) {
        setAccess(result);
      } else if (attempt < RETRY_DELAYS.length) {
        // Still loading as far as callers are concerned; try again shortly.
        retry = setTimeout(() => setAttempt((n) => n + 1), RETRY_DELAYS[attempt]);
      } else {
        setAccess({ organizationId: "", businessRole: null });
      }
    });
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [isSignedIn, businessName, attempt]);

  return access;
};

export default useBusinessAccess;
