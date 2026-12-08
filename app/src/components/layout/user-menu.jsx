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

import { useContext, useState } from "react";
import { useNavigate } from "react-router";
import { useAsgardeo, useUser } from "@asgardeo/react";
import {
  Avatar,
  Box,
  ButtonBase,
  Chip,
  Divider,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import PersonOutlineIcon from "@mui/icons-material/PersonOutline";
import MailOutlineIcon from "@mui/icons-material/MailOutline";
import SwapHorizIcon from "@mui/icons-material/SwapHoriz";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import LogoutIcon from "@mui/icons-material/Logout";
import LightModeOutlinedIcon from "@mui/icons-material/LightModeOutlined";
import DarkModeOutlinedIcon from "@mui/icons-material/DarkModeOutlined";
import KeyboardArrowDownIcon from "@mui/icons-material/KeyboardArrowDown";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import { ACCOUNT_TYPES, IDENTITY_VERIFICATION_STATUS, ROLES, ROUTES } from "../../constants/app-constants";
import { IdentityVerificationContext } from "../../context/identity-verification-provider";
import { THEME_LABELS, THEME_MODES } from "../../theme/theme";
import { useThemeMode } from "../../theme/theme-mode";
import { describeProfile } from "../../util/profile-util";
import useBusinessAccess from "../../hooks/use-business-access";
import useDigestSubscription from "../digest/use-digest-subscription";
import { DIGEST_TONE_COLORS, describeDigest } from "../digest/digest-status";
import CloseAccountDialog from "../user-profile/close-account-dialog";

/**
 * The signed-in customer's menu, top right of the header: profile, the digest, the theme,
 * the token-flow demo page, closing the account and signing out.
 */
const UserMenu = () => {
  const navigate = useNavigate();
  const { signOut } = useAsgardeo();
  const { profile } = useUser();
  const { mode, setMode } = useThemeMode();
  const { isIdentityVerificationEnabled, identityVerificationStatus } = useContext(IdentityVerificationContext);

  const me = describeProfile(profile);
  const isBusiness = me.accountType === ACCOUNT_TYPES.BUSINESS;
  const { businessRole } = useBusinessAccess(isBusiness ? me.businessName : "");
  // As on the old profile page, only business administrators may close the business account,
  // and only once the business's name is known (the dialog needs it to close the right one).
  const canClose = !!me.accountType && (!isBusiness
    || (!!me.businessName && (me.role === ROLES.ADMINISTRATOR || businessRole === ROLES.ADMINISTRATOR)));

  const [anchor, setAnchor] = useState(/** @type {HTMLElement | null} */ (null));
  const [closeOpen, setCloseOpen] = useState(false);
  // Counts the menu's openings: the digest status reloads each time it opens, not when it closes.
  const [opened, setOpened] = useState(0);
  const { subscription } = useDigestSubscription(opened);
  const digest = describeDigest(subscription);
  const verified = isIdentityVerificationEnabled
    && identityVerificationStatus === IDENTITY_VERIFICATION_STATUS.SUCCESS;

  const close = () => setAnchor(null);
  const go = (/** @type {string} */ route) => {
    close();
    navigate(route);
  };

  return (
    <>
      <ButtonBase
        onClick={(e) => { setAnchor(e.currentTarget); setOpened((n) => n + 1); }}
        aria-haspopup="menu"
        aria-expanded={anchor ? "true" : undefined}
        aria-controls={anchor ? "user-menu" : undefined}
        aria-label="Account menu"
        sx={{
          height: 44, borderRadius: 999, pl: 0.5, pr: 1.25, gap: 1.25,
          border: 1, borderColor: "divider", bgcolor: "background.paper", color: "text.primary",
          "&:hover": { bgcolor: "var(--boa-gold-soft)" },
        }}
      >
        <Avatar sx={{ width: 36, height: 36, fontSize: 14, fontWeight: 700, bgcolor: "primary.main", color: "primary.contrastText" }}>
          {me.initials || "?"}
        </Avatar>
        <Typography component="span" sx={{ fontWeight: 600, fontSize: 14, display: { xs: "none", sm: "inline" } }}>
          {me.givenName || me.displayName}
        </Typography>
        <KeyboardArrowDownIcon fontSize="small" />
      </ButtonBase>

      <Menu
        id="user-menu"
        anchorEl={anchor}
        open={!!anchor}
        onClose={close}
        anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
        transformOrigin={{ vertical: "top", horizontal: "right" }}
        slotProps={{ paper: { sx: { width: 300, mt: 1 } } }}
      >
        <Box sx={{ px: 2, pt: 1, pb: 1.5 }}>
          <Typography sx={{ fontWeight: 700 }}>{me.displayName}</Typography>
          {me.email && <Typography variant="body2" color="text.secondary" noWrap>{me.email}</Typography>}
          <Box sx={{ display: "flex", gap: 0.75, mt: 1, flexWrap: "wrap" }}>
            {me.accountType && (
              <Chip size="small" label={isBusiness && me.businessName ? `${me.businessName}` : me.accountType} />
            )}
            {verified && (
              <Chip size="small" label="✓ Verified" sx={{ color: "var(--boa-ok)", bgcolor: "var(--boa-ok-bg)" }} />
            )}
          </Box>
        </Box>
        <Divider />

        <MenuItem onClick={() => go(ROUTES.USER_PROFILE)}>
          <ListItemIcon><PersonOutlineIcon fontSize="small" /></ListItemIcon>
          <ListItemText>Profile &amp; security</ListItemText>
        </MenuItem>
        <MenuItem onClick={() => go(ROUTES.DIGEST)}>
          <ListItemIcon><MailOutlineIcon fontSize="small" /></ListItemIcon>
          <ListItemText>Daily spending digest</ListItemText>
          {subscription !== undefined && (
            <Typography variant="caption" sx={{ fontWeight: 600, color: DIGEST_TONE_COLORS[digest.tone].color, ml: 1 }}>
              ● {digest.label}
            </Typography>
          )}
        </MenuItem>
        <MenuItem component="a" href="/tokenflow" target="_blank" rel="noopener" onClick={close}>
          <ListItemIcon><SwapHorizIcon fontSize="small" /></ListItemIcon>
          <ListItemText>Token flow (demo)</ListItemText>
          <OpenInNewIcon fontSize="inherit" sx={{ color: "text.secondary", ml: 1 }} />
        </MenuItem>

        <Divider />
        <Box sx={{ px: 2, py: 1 }}>
          <Typography variant="caption" color="text.secondary" sx={{ display: "block", mb: 0.75 }}>
            Theme
          </Typography>
          <ToggleButtonGroup
            exclusive
            fullWidth
            size="small"
            color="primary"
            value={mode}
            onChange={(_e, value) => value && setMode(value)}
            aria-label="Theme"
          >
            <ToggleButton value={THEME_MODES.LIGHT} sx={{ textTransform: "none", gap: 0.75 }}>
              <LightModeOutlinedIcon fontSize="small" /> {THEME_LABELS[THEME_MODES.LIGHT]}
            </ToggleButton>
            <ToggleButton value={THEME_MODES.MIDNIGHT} sx={{ textTransform: "none", gap: 0.75 }}>
              <DarkModeOutlinedIcon fontSize="small" /> {THEME_LABELS[THEME_MODES.MIDNIGHT]}
            </ToggleButton>
          </ToggleButtonGroup>
        </Box>
        <Divider />

        {canClose && (
          <MenuItem onClick={() => { close(); setCloseOpen(true); }} sx={{ color: "error.main" }}>
            <ListItemIcon sx={{ color: "inherit" }}><WarningAmberIcon fontSize="small" /></ListItemIcon>
            <ListItemText>{isBusiness ? "Close business account" : "Close account"}</ListItemText>
          </MenuItem>
        )}
        <MenuItem onClick={() => { close(); signOut(); }}>
          <ListItemIcon><LogoutIcon fontSize="small" /></ListItemIcon>
          <ListItemText>Sign out</ListItemText>
        </MenuItem>
      </Menu>

      <CloseAccountDialog
        open={closeOpen}
        onClose={() => setCloseOpen(false)}
        isBusiness={isBusiness}
        businessName={isBusiness ? me.businessName : undefined}
      />
    </>
  );
};

export default UserMenu;
