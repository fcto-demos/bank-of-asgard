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
import { Link as RouterLink } from "react-router";
import { Box, Button, Link, Paper, Typography } from "@mui/material";
import { ROUTES } from "../../constants/app-constants";
import PaymentMethodChip from "./payment-method-chip";
import { formatCurrency } from "../../util/string-util";
import { CARD_SX } from "../../theme/theme";

/**
 * The latest transactions from the transactions API, with a way to seed demo data when an
 * account has none yet.
 *
 * @param {object} props
 * @param {import("./use-transactions-summary").TransactionsSummary | null} props.summary `null` while loading.
 * @param {boolean} props.provisioning
 * @param {() => void} props.onProvision
 */
const RecentTransactionsCard = ({ summary, provisioning, onProvision }) => {
  return (
    <Paper elevation={0} sx={{ ...CARD_SX, p: 2.75, display: "flex", flexDirection: "column" }}>
      <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", mb: 1 }}>
        <Typography variant="h6" component="h2">Recent transactions</Typography>
        {summary && summary.total > 0 && (
          <Link component={RouterLink} to={ROUTES.ACTIVITY} variant="body2" underline="hover" sx={{ fontWeight: 600 }}>
            View all {summary.total}
          </Link>
        )}
      </Box>

      {summary === null ? (
        <Typography variant="body2" color="text.secondary">Loading…</Typography>
      ) : summary.total === 0 ? (
        <Box>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            No transactions provisioned yet.
          </Typography>
          <Button size="small" variant="outlined" color="inherit" onClick={onProvision} disabled={provisioning} sx={{ borderColor: "divider" }}>
            {provisioning ? "Provisioning…" : "Provision demo data"}
          </Button>
        </Box>
      ) : (
        summary.recent.map((/** @type {any} */ t) => (
          <Box
            key={t.id}
            sx={{ display: "flex", alignItems: "center", gap: 1.5, py: 1.1, borderTop: 1, borderColor: "divider" }}
          >
            <Typography variant="caption" color="text.secondary" sx={{ width: 72, flex: "none" }}>{t.date}</Typography>
            <Typography variant="body2" sx={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {t.merchant}
            </Typography>
            <PaymentMethodChip method={t.payment_method} compact />
            <Typography
              variant="body2"
              sx={{ fontWeight: 600, fontVariantNumeric: "tabular-nums", color: t.amount < 0 ? "error.main" : "success.main" }}
            >
              {formatCurrency(t.amount)}
            </Typography>
          </Box>
        ))
      )}
    </Paper>
  );
};

RecentTransactionsCard.propTypes = {
  summary: PropTypes.object,
  provisioning: PropTypes.bool.isRequired,
  onProvision: PropTypes.func.isRequired,
};

export default RecentTransactionsCard;
