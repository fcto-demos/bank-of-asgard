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

import { Link, NavLink } from "react-router";
import { Box } from "@mui/material";
import { ROUTES } from "../../constants/app-constants";
import UserMenu from "./user-menu";

const NAV = [
  { to: ROUTES.HOME, label: "Overview", end: true },
  { to: ROUTES.ACTIVITY, label: "Transactions", end: false },
  { to: ROUTES.FUND_TRANSFER, label: "Transfer", end: false },
  { to: ROUTES.TRANSACTIONS, label: "Assistant", end: false },
];

/** The signed-in header: logo, app navigation and the user menu. */
const AppHeader = () => (
  <Box
    component="header"
    sx={{ position: "relative", zIndex: 20, bgcolor: "var(--boa-head)", borderBottom: 1, borderColor: "divider" }}
  >
    <Box
      sx={{
        maxWidth: 1320, mx: "auto", height: 72, px: { xs: 2, md: 4 },
        display: "flex", alignItems: "center", gap: { xs: 1.5, md: 4 },
      }}
    >
      <Link to={ROUTES.HOME} aria-label="Bank of Asgard, overview" style={{ display: "flex", flex: "none" }}>
        <Box component="img" src="/images/logo.svg" alt="Bank of Asgard" sx={{ height: { xs: 26, sm: 34 }, display: "block" }} />
      </Link>

      <Box component="nav" aria-label="Main" sx={{ display: "flex", gap: 0.5, flex: 1, minWidth: 0, overflowX: "auto" }}>
        {NAV.map(({ to, label, end }) => (
          <Box
            key={to}
            component={NavLink}
            to={to}
            end={end}
            sx={{
              px: { xs: 1, sm: 1.75 }, py: 1, borderRadius: "8px", fontSize: 14, fontWeight: 600,
              whiteSpace: "nowrap", textDecoration: "none", color: "text.primary",
              "&:hover": { color: "primary.main", textDecoration: "none" },
              "&.active": { bgcolor: "var(--boa-gold-soft)", color: "primary.main" },
            }}
          >
            {label}
          </Box>
        ))}
      </Box>

      <UserMenu />
    </Box>
  </Box>
);

export default AppHeader;
