import { useCallback, useEffect, useState } from "react";
import { useAsgardeo } from "@asgardeo/react";
import { getSubscription } from "../../api/digest";

/** @typedef {import("../../api/digest").Subscription} Subscription */

/**
 * The signed-in customer's Daily digest subscription, for showing its status outside the
 * digest page. The digest agent is optional: if it can't be reached, `subscription` stays
 * `undefined` and callers show nothing about it.
 *
 * @param {unknown} [reloadKey] Reload whenever this changes (for example the current path).
 * @returns {{ subscription: Subscription | null | undefined, reload: () => void }}
 *   `null` when the customer has no subscription, `undefined` while unknown.
 */
const useDigestSubscription = (reloadKey) => {
  const { isSignedIn, getAccessToken } = useAsgardeo();
  const [subscription, setSubscription] = useState(/** @type {Subscription | null | undefined} */ (undefined));

  const reload = useCallback(() => {
    if (!isSignedIn) {
      setSubscription(undefined);
      return;
    }
    getAccessToken()
      .then((token) => getSubscription(token))
      .then(setSubscription)
      .catch(() => setSubscription(undefined));
  }, [isSignedIn, getAccessToken]);

  useEffect(() => { reload(); }, [reload, reloadKey]);

  return { subscription, reload };
};

export default useDigestSubscription;
