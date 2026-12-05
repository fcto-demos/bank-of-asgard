import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { Alert, Button } from "@mui/material";
import { ROUTES } from "../../constants/app-constants";
import useDigestSubscription from "./use-digest-subscription";

const DISMISSED_KEY = "digestRenewBannerDismissed";

/**
 * Shown on every page while the Daily digest agent has lost its access (the subscription
 * needs the customer's consent again), so a customer who never opens the digest page still
 * learns why the digests stopped. Not shown on the digest page itself, which has its own
 * "Access expired" state and "Give access" button. Dismissable for the browser session.
 */
const DigestRenewBanner = () => {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  // Reloaded on every navigation, so it disappears once access is renewed.
  const { subscription } = useDigestSubscription(pathname);
  const [dismissed, setDismissed] = useState(() => sessionStorage.getItem(DISMISSED_KEY) === "1");

  // A dismissal covers one expiry: once access works again, a later expiry shows the banner.
  useEffect(() => {
    if (subscription !== undefined && subscription?.status !== "needs_reconsent") {
      sessionStorage.removeItem(DISMISSED_KEY);
      setDismissed(false);
    }
  }, [subscription]);

  if (dismissed || pathname === ROUTES.DIGEST || subscription?.status !== "needs_reconsent") {
    return null;
  }

  const dismiss = () => {
    sessionStorage.setItem(DISMISSED_KEY, "1");
    setDismissed(true);
  };

  return (
    <Alert
      severity="warning"
      onClose={dismiss}
      sx={{ borderRadius: 0 }}
      action={
        <Button color="inherit" size="small" onClick={() => navigate(ROUTES.DIGEST)}>
          Renew access
        </Button>
      }
    >
      Your Daily spending digest has stopped: the agent&apos;s access to your spending summary expired.
      Renew it to get your digests again.
    </Alert>
  );
};

export default DigestRenewBanner;
