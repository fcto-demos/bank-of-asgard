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

import { useContext } from "react";
import PropTypes from "prop-types";
import { useUser } from "@asgardeo/react";
import { Box, Chip, Typography } from "@mui/material";
import { IDENTITY_VERIFICATION_STATUS } from "../constants/app-constants";
import { IdentityVerificationContext } from "../context/identity-verification-provider";
import IdentityVerificationStatus from "../components/identity-verification/identity-verification-status";
import AssistantPanel from "../components/assistant/assistant-panel";
import { TRANSACTION_PROMPTS } from "../components/assistant/prompts";
import AccountsCard from "../components/dashboard/accounts-card";
import DigestStatusCard from "../components/dashboard/digest-status-card";
import RecentTransactionsCard from "../components/dashboard/recent-transactions-card";
import useTransactionsSummary from "../components/dashboard/use-transactions-summary";
import { describeProfile } from "../util/profile-util";

const greeting = () => {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
};

/**
 * The assistant, centre stage, with the customer's accounts, digest and recent spending
 * beside it. The page width matches the header.
 *
 * @param {object} props
 * @param {React.ReactNode} props.children
 */
export const DashboardLayout = ({ children }) => (
  <Box sx={{ maxWidth: 1320, mx: "auto", px: { xs: 2, md: 4 }, py: { xs: 3, md: 4 } }}>{children}</Box>
);

DashboardLayout.propTypes = {
  children: PropTypes.node,
};

/**
 * The chat with the account cards beside it, as both dashboards show it.
 * @param {{ suggestions?: string[] }} props The example prompts (default: the personal list).
 */
export const DashboardOverview = ({ suggestions = TRANSACTION_PROMPTS }) => {
  const { summary, provisioning, provision } = useTransactionsSummary();

  return (
    <Box sx={{ display: "flex", gap: 3, alignItems: "flex-start", flexWrap: "wrap" }}>
      <AssistantPanel
        subtitle="Transactions, savings goals, tax returns and branches"
        placeholder="Ask about your accounts, spending or branches…"
        suggestions={suggestions}
        height={640}
        defaultWidth={760}
      />
      <Box sx={{ flex: 1, minWidth: 300, display: "flex", flexDirection: "column", gap: 2 }}>
        <AccountsCard cardBalance={summary?.card_balance ?? undefined} />
        <DigestStatusCard />
        <RecentTransactionsCard summary={summary} provisioning={provisioning} onProvision={provision} />
      </Box>
    </Box>
  );
};

DashboardOverview.propTypes = {
  suggestions: PropTypes.arrayOf(PropTypes.string),
};

/** Greeting with the identity-verification state. */
export const DashboardGreeting = () => {
  const { profile } = useUser();
  const { isIdentityVerificationEnabled, identityVerificationStatus } = useContext(IdentityVerificationContext);
  const { givenName } = describeProfile(profile);
  const verified = isIdentityVerificationEnabled
    && identityVerificationStatus === IDENTITY_VERIFICATION_STATUS.SUCCESS;

  return (
    <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, flexWrap: "wrap", mb: 3 }}>
      <Typography variant="h4" component="h1" sx={{ fontWeight: 600, fontSize: { xs: 24, md: 30 } }}>
        {greeting()}{givenName ? `, ${givenName}` : ""}
      </Typography>
      {verified && (
        <Chip size="small" label="✓ Identity verified" sx={{ color: "var(--boa-ok)", bgcolor: "var(--boa-ok-bg)", fontWeight: 600 }} />
      )}
    </Box>
  );
};

/** The personal customer's home once signed in. */
const DashboardPage = () => {
  const { isIdentityVerificationEnabled } = useContext(IdentityVerificationContext);

  return (
    <>
      {isIdentityVerificationEnabled && <IdentityVerificationStatus />}
      <DashboardLayout>
        <DashboardGreeting />
        <DashboardOverview />
      </DashboardLayout>
    </>
  );
};

export default DashboardPage;
