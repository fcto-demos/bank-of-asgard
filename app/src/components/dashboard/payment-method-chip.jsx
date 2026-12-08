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
import { Chip } from "@mui/material";
import CreditCardIcon from "@mui/icons-material/CreditCard";
import AccountBalanceOutlinedIcon from "@mui/icons-material/AccountBalanceOutlined";

/**
 * How a transaction was paid: on the Live+ credit card, or through the account.
 * @param {{ method?: string, compact?: boolean }} props `compact` shows only the icon.
 */
const PaymentMethodChip = ({ method, compact = false }) => {
  const card = method === "card";
  const label = card ? "Live+ card" : "Account";
  const icon = card ? <CreditCardIcon /> : <AccountBalanceOutlinedIcon />;

  return (
    <Chip
      size="small"
      icon={icon}
      label={compact ? undefined : label}
      title={card ? "Paid with the Live+ credit card" : "Paid through the account"}
      aria-label={compact ? label : undefined}
      sx={{
        fontWeight: 600,
        color: card ? "primary.main" : "text.secondary",
        bgcolor: card ? "var(--boa-gold-soft)" : "action.hover",
        "& .MuiChip-icon": { color: "inherit", fontSize: 16, ...(compact && { mx: 0.75 }) },
        ...(compact && { "& .MuiChip-label": { display: "none" } }),
      }}
    />
  );
};

PaymentMethodChip.propTypes = {
  method: PropTypes.string,
  compact: PropTypes.bool,
};

export default PaymentMethodChip;
