import { useEffect } from "react";
import { useAsgardeo } from "@asgardeo/react";
import axios from "axios";
import { environmentConfig } from "../../util/environment-util";

// Once per page load. Not kept in sessionStorage: that survives a sign-out in the same tab, so the
// next user to sign in there would be skipped.
let checked = false;

/**
 * Finishes a new customer's signup at their first sign-in (signup roles, demo transactions,
 * joining their business): signup itself can't, because the account may only exist once it is
 * approved. The server does nothing for an account that is already set up. When it did set the
 * account up, the page reloads, so what it shows reflects the new roles. Renders nothing.
 */
const CompleteSignup = () => {
  const { isSignedIn, getAccessToken } = useAsgardeo();

  useEffect(() => {
    if (!isSignedIn || checked) {
      return;
    }
    checked = true;
    getAccessToken()
      .then((token) => axios.post(`${environmentConfig.API_SERVICE_URL}/complete-signup`, {}, {
        headers: { Authorization: `Bearer ${token}` },
      }))
      .then((response) => {
        if (response.data?.completed) {
          window.location.reload();
        }
      })
      .catch((error) => console.error("Could not finish setting up the account", error));
  }, [isSignedIn, getAccessToken]);

  return null;
};

export default CompleteSignup;
