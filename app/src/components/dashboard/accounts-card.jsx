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
import { Link as RouterLink, useNavigate } from "react-router";
import { Box, Button, Link, Paper, Typography } from "@mui/material";
import ArrowForwardIcon from "@mui/icons-material/ArrowForward";
import LockOutlinedIcon from "@mui/icons-material/LockOutlined";
import { BankAccountContext } from "../../context/bank-account-provider";
import { ROUTES } from "../../constants/app-constants";
import { formatCurrency } from "../../util/string-util";
import { environmentConfig } from "../../util/environment-util";
import { CARD_SX } from "../../theme/theme";

// Demo card number; the card's balance comes from the provisioned transactions.
const CARD_NUMBER = "4574-3434-2984-2365";

/**
 * Balances and the transfer entry point (the step-up authentication demo).
 * @param {object} props
 * @param {string} [props.title]
 * @param {number | null} [props.cardBalance] What the last 30 days of card purchases owe
 *   (negative); `null` or absent when no transactions are provisioned yet.
 */
const AccountsCard = ({ title = "Accounts", cardBalance }) => {
  const navigate = useNavigate();
  const { bankAccountData } = useContext(BankAccountContext);

  return (
    <Paper elevation={0} sx={{ ...CARD_SX, p: 2.75, display: "flex", flexDirection: "column", gap: 2 }}>
      <Typography variant="h6" component="h2">{title}</Typography>

      <Box>
        <Typography variant="body2" color="text.secondary">
          Savings account · {bankAccountData.accountNumber}
        </Typography>
        <Typography sx={{ fontSize: "1.75rem", fontWeight: 700, letterSpacing: "-0.02em", fontVariantNumeric: "tabular-nums" }}>
          {formatCurrency(bankAccountData.balance)}
        </Typography>
      </Box>

      <Box
        sx={{
          display: "flex",
          alignItems: "center",
          gap: 1.75,
          p: 1.75,
          borderRadius: "12px",
          border: 1,
          borderColor: "divider",
          bgcolor: "var(--boa-chat)",
        }}
      >
        <Box
          aria-hidden="true"
          sx={{ width: 52, height: 34, borderRadius: "6px", flex: "none", background: "linear-gradient(135deg, #C9A15A, #8A6424)" }}
        />
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Box sx={{ display: "flex", justifyContent: "space-between", gap: 1 }}>
            <Typography variant="body2" sx={{ fontWeight: 600 }}>Live+ credit card</Typography>
            <Typography variant="body2" color="text.secondary">•••• {CARD_NUMBER.slice(-4)}</Typography>
          </Box>
          <Typography sx={{ fontWeight: 600, fontSize: "1.1rem", fontVariantNumeric: "tabular-nums" }}>
            {typeof cardBalance === "number" ? formatCurrency(cardBalance) : "—"}
          </Typography>
          {typeof cardBalance === "number" ? (
            <Link component={RouterLink} to={`${ROUTES.ACTIVITY}?paid=card`} variant="caption" underline="hover">
              Card purchases, last 30 days · view
            </Link>
          ) : (
            <Typography variant="caption" color="text.secondary">No card activity yet</Typography>
          )}
        </Box>
      </Box>

      <Button
        variant="contained"
        size="large"
        endIcon={<ArrowForwardIcon />}
        onClick={() => navigate(ROUTES.FUND_TRANSFER)}
        sx={{ minHeight: 46 }}
      >
        Transfer money
      </Button>
      <Box sx={{ display: "flex", gap: 1, color: "text.secondary" }}>
        <LockOutlinedIcon sx={{ fontSize: 15, mt: "2px" }} />
        <Typography variant="caption">
          Transfers over {formatCurrency(environmentConfig.TRANSFER_THRESHOLD)} ask you to confirm it&apos;s you.
        </Typography>
      </Box>
    </Paper>
  );
};

AccountsCard.propTypes = {
  title: PropTypes.string,
  cardBalance: PropTypes.number,
};

export default AccountsCard;
