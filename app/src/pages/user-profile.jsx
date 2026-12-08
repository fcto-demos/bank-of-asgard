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

import { useEffect, useState, useContext } from "react";
import PropTypes from "prop-types";
import { useNavigate } from "react-router";
import { useAsgardeo } from "@asgardeo/react";
import {
  Avatar,
  Box,
  Button,
  Chip,
  CircularProgress,
  Collapse,
  Divider,
  Paper,
  Typography,
} from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import EditOutlinedIcon from "@mui/icons-material/EditOutlined";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import EditProfile from "../components/user-profile/edit-profile";
import ResetPasswordForm from "../components/user-profile/reset-password-form";
import PasskeySetup from "../components/passkey-setup/passkey-setup";
import TotpSetup from "../components/totp/totp-setup";
import { ACCOUNT_TYPES, IDENTITY_VERIFICATION_STATUS, ROUTES } from "../constants/app-constants";
import { environmentConfig } from "../util/environment-util";
import IdentityVerificationStatus from "../components/identity-verification/identity-verification-status";
import { IdentityVerificationContext } from "../context/identity-verification-provider";
import { DashboardLayout } from "./dashboard";
import { CARD_SX } from "../theme/theme";

/** @type {Record<string, { label: string, color: string, bg: string }>} */
const IDV_CHIPS = {
  [IDENTITY_VERIFICATION_STATUS.SUCCESS]: { label: "✓ Verified", color: "var(--boa-ok)", bg: "var(--boa-ok-bg)" },
  [IDENTITY_VERIFICATION_STATUS.IN_PROGRESS]: { label: "Verification in progress", color: "var(--boa-gold)", bg: "var(--boa-gold-soft)" },
  [IDENTITY_VERIFICATION_STATUS.FAILED]: { label: "Verification failed", color: "var(--boa-danger)", bg: "var(--boa-danger-bg)" },
};
const IDV_NOT_VERIFIED = { label: "Not verified", color: "var(--boa-danger)", bg: "var(--boa-danger-bg)" };

/**
 * One label/value row of the profile details.
 * @param {{ label: string, value?: string, mono?: boolean }} props
 */
const Detail = ({ label, value, mono }) => (
  <Box sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", sm: "140px 1fr" }, gap: { xs: 0.25, sm: 2 }, py: 1.25, borderBottom: 1, borderColor: "divider" }}>
    <Typography variant="body2" color="text.secondary">{label}</Typography>
    <Typography variant="body2" sx={{ fontWeight: 500, wordBreak: "break-all", ...(mono && { fontFamily: "monospace", fontSize: 13 }) }}>
      {value || "—"}
    </Typography>
  </Box>
);

Detail.propTypes = {
  label: PropTypes.string.isRequired,
  value: PropTypes.string,
  mono: PropTypes.bool,
};

/** Drops the user-store domain ("DEFAULT/freya" → "freya"). */
const shortUserName = (/** @type {string} */ username) => username.split("/").pop() || username;

/** Profile & security: the customer's details, editable, and their sign-in methods. */
const UserProfilePage = () => {
  const navigate = useNavigate();
  const { isSignedIn, signIn, http } = useAsgardeo();
  const {
    isIdentityVerificationEnabled,
    isIdVStatusLoading,
    identityVerificationStatus,
    reloadIdentityVerificationStatus,
  } = useContext(IdentityVerificationContext);

  const [userInfo, setUserInfo] = useState(/** @type {any} */ (null));
  const [showEditForm, setShowEditForm] = useState(false);
  const [showTechnical, setShowTechnical] = useState(false);
  const [isPasswordFormOpen, setIsPasswordFormOpen] = useState(false);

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
    //getIdToken();     // Update after the fix with refresh token
  }, []);

  const handleUpdateSuccess = () => {
    getUserInfo(); // Remove after the fix with refresh token
    reloadIdentityVerificationStatus();
    setShowEditForm(false);

    // updateToken().then(() => {    // Use after the fix with refresh token
    //   getUpdatedUser();
    //   setShowEditForm(false);
    // });
  };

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
          role: response.data.roles?.[0]?.display || "",
          email: response.data.emails?.[0] || "",
          givenName: response.data.name?.givenName || "",
          familyName: response.data.name?.familyName || "",
          mobile: response.data.phoneNumbers?.[0]?.value || "",
          country: response.data["urn:scim:wso2:schema"]?.country || "",
          birthdate: response.data["urn:scim:wso2:schema"]?.dateOfBirth || "",
          picture: response.data.picture || "",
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

  const isBusiness = userInfo.accountType === ACCOUNT_TYPES.BUSINESS;
  const fullName = [userInfo.givenName, userInfo.familyName].filter(Boolean).join(" ") || shortUserName(userInfo.username);
  const initials = ((userInfo.givenName?.[0] || "") + (userInfo.familyName?.[0] || "")).toUpperCase() || fullName.slice(0, 2).toUpperCase();
  const idvChip = isIdentityVerificationEnabled && !isIdVStatusLoading
    ? IDV_CHIPS[identityVerificationStatus] || IDV_NOT_VERIFIED
    : null;

  return (
    <>
      {isIdentityVerificationEnabled && <IdentityVerificationStatus />}
      <DashboardLayout>
        <Button
          startIcon={<ArrowBackIcon />}
          onClick={() => navigate(ROUTES.HOME)}
          color="inherit"
          sx={{ mb: 1, ml: -1, color: "text.secondary" }}
        >
          Back to dashboard
        </Button>
        <Typography variant="h4" component="h1" sx={{ fontWeight: 600, fontSize: { xs: 24, md: 30 }, mb: 3 }}>
          Profile &amp; security
        </Typography>

        <Box sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", md: "minmax(0, 7fr) minmax(0, 5fr)" }, gap: 3, alignItems: "start" }}>
          {/* Profile */}
          <Paper elevation={0} sx={{ ...CARD_SX, p: { xs: 2.5, md: 3.5 } }}>
            <Box sx={{ display: "flex", alignItems: "center", gap: 2, mb: 3, flexWrap: "wrap" }}>
              <Avatar sx={{ width: 64, height: 64, fontSize: 22, fontWeight: 700, bgcolor: "primary.main", color: "primary.contrastText" }}>
                {initials}
              </Avatar>
              <Box sx={{ flex: 1, minWidth: 180 }}>
                <Typography variant="h5" component="h2" sx={{ fontWeight: 600 }}>{fullName}</Typography>
                <Box sx={{ display: "flex", gap: 0.75, mt: 0.75, flexWrap: "wrap" }}>
                  <Chip size="small" label={isBusiness && userInfo.businessName ? `${userInfo.accountType} · ${userInfo.businessName}` : userInfo.accountType} />
                  {isBusiness && userInfo.role && <Chip size="small" label={userInfo.role} />}
                  {idvChip && <Chip size="small" label={idvChip.label} sx={{ color: idvChip.color, bgcolor: idvChip.bg, fontWeight: 600 }} />}
                </Box>
              </Box>
              {!showEditForm && (
                <Button variant="outlined" color="inherit" startIcon={<EditOutlinedIcon />} onClick={() => setShowEditForm(true)} sx={{ borderColor: "divider" }}>
                  Edit profile
                </Button>
              )}
            </Box>

            {showEditForm ? (
              <EditProfile
                userInfo={userInfo}
                onUpdateSuccess={handleUpdateSuccess}
                onCancel={() => setShowEditForm(false)}
              />
            ) : (
              <>
                <Box sx={{ borderTop: 1, borderColor: "divider" }}>
                  <Detail label="Email" value={userInfo.email} />
                  <Detail label="Mobile" value={userInfo.mobile} />
                  <Detail label="Country" value={userInfo.country} />
                  <Detail label="Date of birth" value={userInfo.birthdate} />
                  {isBusiness && <Detail label="Business" value={userInfo.businessName} />}
                </Box>
                <Button
                  size="small"
                  color="inherit"
                  onClick={() => setShowTechnical((v) => !v)}
                  aria-expanded={showTechnical}
                  endIcon={<ExpandMoreIcon sx={{ transform: showTechnical ? "rotate(180deg)" : "none", transition: "transform 150ms" }} />}
                  sx={{ mt: 2, ml: -1, color: "text.secondary" }}
                >
                  Technical details
                </Button>
                <Collapse in={showTechnical}>
                  <Detail label="Username" value={shortUserName(userInfo.username)} mono />
                  <Detail label="User ID" value={userInfo.userId} mono />
                </Collapse>
              </>
            )}
          </Paper>

          {/* Security */}
          <Paper elevation={0} sx={{ ...CARD_SX, p: { xs: 2.5, md: 3.5 } }}>
            <Typography variant="h5" component="h2" sx={{ fontWeight: 600, mb: 2.5 }}>Security</Typography>

            <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 600 }}>Password</Typography>
            {isPasswordFormOpen ? (
              <Box className="contact_section" sx={{ mt: 1.5 }}>
                <ResetPasswordForm
                  username={userInfo.username}
                  onFormClosed={() => setIsPasswordFormOpen(false)}
                />
              </Box>
            ) : (
              <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 2, mt: 0.5, flexWrap: "wrap" }}>
                <Typography variant="body2" color="text.secondary">Change the password you sign in with.</Typography>
                <Button variant="outlined" color="inherit" onClick={() => setIsPasswordFormOpen(true)} sx={{ borderColor: "divider" }}>
                  Change password
                </Button>
              </Box>
            )}

            <Divider sx={{ my: 3 }} />

            {isBusiness && (
              <>
                <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 600 }}>Authenticator app</Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
                  Use a one-time code from an authenticator app as a second factor.
                </Typography>
              </>
            )}
            <Box className="contact_section">
              <Box className="contact_form-container profile-edit">
                {isBusiness ? <TotpSetup /> : <PasskeySetup />}
              </Box>
            </Box>
          </Paper>
        </Box>
      </DashboardLayout>
    </>
  );
};

export default UserProfilePage;
