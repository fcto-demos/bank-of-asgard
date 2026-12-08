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

import { useContext, useEffect, useState } from "react";
import PropTypes from "prop-types";
import { useAsgardeo, useUser } from "@asgardeo/react";
import { Box, Chip, CircularProgress, Tab, Tabs, Typography } from "@mui/material";
import { ACCOUNT_TYPES, ROLES } from "../constants/app-constants";
import { environmentConfig } from "../util/environment-util";
import IdentityVerificationStatus from "../components/identity-verification/identity-verification-status";
import { IdentityVerificationContext } from "../context/identity-verification-provider";
import ContextSwitch from "../sdk/ContextSwitch";
import BusinessMemberContent from "../components/business-user-profile/business-member-content";
import IDPList from "../components/business-user-profile/idp-list";
import ManageUsers from "../components/business-user-profile/manage-users";
import BusinessProfileCard from "../components/business-user-profile/business-profile-card";
import useBusinessAccess from "../hooks/use-business-access";
import { DashboardGreeting, DashboardLayout, DashboardOverview } from "./dashboard";
import { BUSINESS_PROMPTS } from "../components/assistant/prompts";

const MEMBER_ROLES = [ ROLES.MEMBER, ROLES.MANAGER, ROLES.AUDITOR ];

const TABS = {
  OVERVIEW: "overview",
  TEAM: "team",
  IDPS: "idps",
  BUSINESS: "business",
};

// Scopes for the organization-switched token the admin tabs use.
const ORG_SCOPES = "openid profile internal_login internal_org_application_mgt_update internal_org_application_mgt_delete internal_org_application_mgt_create internal_org_application_mgt_view internal_org_user_mgt_update internal_org_user_mgt_delete internal_org_user_mgt_list internal_org_user_mgt_create internal_org_user_mgt_view internal_org_idp_view internal_org_idp_delete internal_org_idp_update internal_org_idp_create internal_org_role_mgt_delete internal_org_role_mgt_create internal_org_role_mgt_update internal_org_role_mgt_view";

/**
 * A legacy business-admin component (it brings its own heading and form classes) in a card.
 * @param {{ children: React.ReactNode }} props
 */
const LegacyCard = ({ children }) => (
  <Box className="legacy-card contact_section">
    <div className="contact_form-container profile-edit">{children}</div>
  </Box>
);

LegacyCard.propTypes = {
  children: PropTypes.node,
};

/** The business customer's home: the dashboard, and for administrators the business's admin tabs. */
const BusinessProfilePage = () => {
  const { isSignedIn, signIn, http } = useAsgardeo();
  const { isIdentityVerificationEnabled } = useContext(IdentityVerificationContext);
  const { flattenedProfile } = useUser();

  const [userInfo, setUserInfo] = useState(/** @type {any} */ (null));
  const [tab, setTab] = useState(TABS.OVERVIEW);

  const businessName = userInfo?.businessName || flattenedProfile?.businessName || "";
  const { organizationId, businessRole } = useBusinessAccess(businessName);

  const request = (/** @type {object} */ requestConfig) =>
    http.request(requestConfig)
      .then((response) => ({
        ...response,
        data: typeof response.data === "string" ? JSON.parse(response.data) : response.data,
      }))
      .catch((error) => error);

  useEffect(() => {
    if (!isSignedIn) {
      signIn();
    }
  }, []);

  useEffect(() => {
    getUserInfo();
  }, []);

  const getUserInfo = () => {
    request({
      headers: {
        Accept: "application/json",
        "Content-Type": "application/scim+json",
      },
      method: "GET",
      url: `${environmentConfig.IDP_BASE_URL}/scim2/Me`,
    }).then((response) => {
      if (response.data) {
        const custom = response.data["urn:scim:schemas:extension:custom:User"];
        setUserInfo({
          userId: response.data.id || "",
          username: response.data.userName || "",
          accountType: custom?.accountType || response.data.accountType || "N/A",
          businessName: custom?.businessName || response.data.businessName || "",
          email: response.data.emails?.[0] || "",
          givenName: response.data.name?.givenName || "",
          familyName: response.data.name?.familyName || "",
          mobile: response.data.phoneNumbers?.[0]?.value || "",
          country: response.data["urn:scim:wso2:schema"]?.country || "",
          birthdate: response.data["urn:scim:wso2:schema"]?.dateOfBirth || "",
          picture: response.data.picture || "",
          role: response.data.roles?.[0]?.display || "N/A"
        });
      }
      return;
    });
  };

  if (!userInfo) {
    return (
      <Box sx={{ display: "grid", placeItems: "center", py: 10 }}>
        <CircularProgress />
      </Box>
    );
  }

  // Users created inside the business carry their role in their own profile; customers who
  // registered for a business get theirs from the server.
  const memberRole = [ userInfo.role, businessRole ].find((role) => MEMBER_ROLES.includes(role ?? "")) ?? null;
  const isBusinessAdmin = userInfo.role === ROLES.ADMINISTRATOR || businessRole === ROLES.ADMINISTRATOR;
  const roleLoading = !memberRole && !isBusinessAdmin && businessRole === undefined && !!userInfo.businessName;
  const roleLabel = isBusinessAdmin ? ROLES.ADMINISTRATOR : memberRole;

  const renderContent = () => {
    if (userInfo.accountType !== ACCOUNT_TYPES.BUSINESS) return null;
    if (memberRole) return <BusinessMemberContent role={memberRole} />;
    if (roleLoading) {
      return (
        <Box sx={{ display: "grid", placeItems: "center", py: 8 }}>
          <CircularProgress />
        </Box>
      );
    }
    if (!isBusinessAdmin) {
      return (
        <Typography sx={{ my: 4 }}>
          We&apos;re setting up your access to {userInfo.businessName || "your business"}. If this
          message stays, please contact the bank.
        </Typography>
      );
    }

    return (
      <>
        <Tabs
          value={tab}
          onChange={(_e, value) => setTab(value)}
          variant="scrollable"
          allowScrollButtonsMobile
          sx={{ mb: 3, borderBottom: 1, borderColor: "divider" }}
        >
          <Tab value={TABS.OVERVIEW} label="Overview" />
          <Tab value={TABS.TEAM} label="Team" />
          <Tab value={TABS.IDPS} label="Sign-in & IdPs" />
          <Tab value={TABS.BUSINESS} label="Business profile" />
        </Tabs>

        {tab === TABS.OVERVIEW && <DashboardOverview suggestions={BUSINESS_PROMPTS} />}

        {/* Mounted once so the organization switch happens once, not on every tab change. */}
        {organizationId && (
          <Box hidden={tab === TABS.OVERVIEW}>
            <ContextSwitch organizationId={organizationId} scopes={ORG_SCOPES}>
              <Box sx={{ maxWidth: 960 }}>
                {tab === TABS.TEAM && (
                  <LegacyCard><ManageUsers organizationId={organizationId} /></LegacyCard>
                )}
                {tab === TABS.IDPS && (
                  <LegacyCard><IDPList organizationId={organizationId} /></LegacyCard>
                )}
                {tab === TABS.BUSINESS && (
                  <LegacyCard><BusinessProfileCard organizationId={organizationId} userInfo={userInfo} /></LegacyCard>
                )}
              </Box>
            </ContextSwitch>
          </Box>
        )}
      </>
    );
  };

  return (
    <>
      {isIdentityVerificationEnabled && <IdentityVerificationStatus />}
      <DashboardLayout>
        <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, flexWrap: "wrap" }}>
          <DashboardGreeting />
          {userInfo.businessName && (
            <Box sx={{ display: "flex", gap: 0.75, mb: 3, flexWrap: "wrap" }}>
              <Chip size="small" label={userInfo.businessName} sx={{ fontWeight: 600 }} />
              {roleLabel && <Chip size="small" variant="outlined" label={roleLabel} sx={{ borderColor: "divider" }} />}
            </Box>
          )}
        </Box>
        {renderContent()}
      </DashboardLayout>
    </>
  );
};

export default BusinessProfilePage;
