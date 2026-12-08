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

import PropTypes from "prop-types";
import { Box, Paper, Typography } from "@mui/material";
import AutoAwesomeOutlinedIcon from "@mui/icons-material/AutoAwesomeOutlined";
import LockOutlinedIcon from "@mui/icons-material/LockOutlined";
import { environmentConfig } from "../../util/environment-util";
import { CARD_SX } from "../../theme/theme";

/**
 * @param {{ icon: React.ReactNode, title: string, children: React.ReactNode }} props
 */
const InfoCard = ({ icon, title, children }) => (
  <Paper elevation={0} sx={{ ...CARD_SX, p: 2.75 }}>
    <Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 1.25 }}>
      <Box sx={{ color: "primary.main", display: "flex" }}>{icon}</Box>
      <Typography variant="h6" component="h2">{title}</Typography>
    </Box>
    {children}
  </Paper>
);

InfoCard.propTypes = {
  icon: PropTypes.node,
  title: PropTypes.string.isRequired,
  children: PropTypes.node,
};

/** How the assistant works and how it reaches the customer's data, beside the chat. */
const TransactionInfoPanel = () => (
  <Box sx={{ flex: 1, minWidth: 280, display: "flex", flexDirection: "column", gap: 2 }}>
    <InfoCard icon={<AutoAwesomeOutlinedIcon fontSize="small" />} title="How it works">
      <Typography variant="body2" color="text.secondary">
        {environmentConfig.AGENT_NAME}, the Asgard Assistant, answers in plain language. It hands
        each question to the right agent: branches, your transactions, savings goals or your tax
        return. Pick a suggestion under the chat to try one.
      </Typography>
    </InfoCard>

    <InfoCard icon={<LockOutlinedIcon fontSize="small" />} title="Your data stays private">
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        The assistant accesses your transactions using a secure
        <strong> On-Behalf-Of (OBO)</strong> token — a short-lived,
        scoped credential that allows the AI to act on your behalf
        without ever seeing your password.
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        When you first ask about your transactions, you&apos;ll be prompted
        to approve access via Choreo Identity Server. The AI agent only receives your
        transaction data — nothing else.
      </Typography>
      <Typography variant="caption" color="text.secondary">
        Powered by Choreo Identity Server &bull; OAuth 2.0 On-Behalf-Of flow
      </Typography>
      {environmentConfig.AWS_BRANDING && (
        <Box sx={{ mt: 1.5 }}>
          <img src="/images/powered-by-aws.png" alt="Powered by AWS" style={{ height: "140px" }} />
        </Box>
      )}
    </InfoCard>
  </Box>
);

export default TransactionInfoPanel;
