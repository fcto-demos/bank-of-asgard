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

import { useNavigate } from "react-router";
import { Box, Button, Chip, Paper, Typography } from "@mui/material";
import { ROUTES } from "../../constants/app-constants";
import { CARD_SX } from "../../theme/theme";
import useDigestSubscription from "../digest/use-digest-subscription";
import { DIGEST_TONE_COLORS, describeDigest } from "../digest/digest-status";

/** Status and entry point of the Daily spending digest (the autonomous agent demo). */
const DigestStatusCard = () => {
  const navigate = useNavigate();
  const { subscription } = useDigestSubscription();
  const status = describeDigest(subscription);
  const tone = DIGEST_TONE_COLORS[status.tone];

  const text = subscription?.status === "active"
    ? `An agent summarises your last 7 days of spending every day at ${subscription.runTime} (${subscription.timeZone}).`
    : status.text;

  return (
    <Paper elevation={0} sx={{ ...CARD_SX, p: 2.75, display: "flex", flexDirection: "column", gap: 1.25 }}>
      <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 1 }}>
        <Typography variant="h6" component="h2">Daily spending digest</Typography>
        {subscription !== undefined && (
          <Chip size="small" label={`● ${status.label}`} sx={{ color: tone.color, bgcolor: tone.bg }} />
        )}
      </Box>
      <Typography variant="body2" color={status.tone === "danger" ? "error" : "text.secondary"}>
        {text}
      </Typography>
      <Button variant="outlined" color="inherit" onClick={() => navigate(ROUTES.DIGEST)} sx={{ borderColor: "divider", mt: 0.5 }}>
        {status.button}
      </Button>
    </Paper>
  );
};

export default DigestStatusCard;
