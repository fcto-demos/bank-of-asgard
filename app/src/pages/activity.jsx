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

import { useMemo, useState } from "react";
import PropTypes from "prop-types";
import { useNavigate, useSearchParams } from "react-router";
import {
  Box,
  Button,
  CircularProgress,
  InputAdornment,
  MenuItem,
  Paper,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TablePagination,
  TableRow,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import SearchIcon from "@mui/icons-material/Search";
import { ROUTES } from "../constants/app-constants";
import { formatCurrency } from "../util/string-util";
import { CARD_SX } from "../theme/theme";
import useTransactionsSummary from "../components/dashboard/use-transactions-summary";
import PaymentMethodChip from "../components/dashboard/payment-method-chip";
import { DashboardLayout } from "./dashboard";

// The server returns at most this many; the generated demo data stays well below it.
const MAX_TRANSACTIONS = 500;
const ALL = "all";
const PAID_FILTERS = [ALL, "card", "account"];

const capitalize = (/** @type {string} */ text) => text.charAt(0).toUpperCase() + text.slice(1);
const monthLabel = (/** @type {string} */ month) =>
  new Date(`${month}-01T00:00:00`).toLocaleDateString(undefined, { month: "long", year: "numeric" });
const NUM_SX = { fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" };

/**
 * One figure above the table.
 * @param {{ label: string, value: string, color?: string }} props
 */
const Stat = ({ label, value, color }) => (
  <Paper elevation={0} sx={{ ...CARD_SX, px: 2.25, py: 1.75, flex: "1 1 160px" }}>
    <Typography variant="caption" color="text.secondary">{label}</Typography>
    <Typography sx={{ ...NUM_SX, fontWeight: 700, fontSize: "1.25rem", color }}>{value}</Typography>
  </Paper>
);

Stat.propTypes = {
  label: PropTypes.string.isRequired,
  value: PropTypes.string.isRequired,
  color: PropTypes.string,
};

/** Every transaction on record, searchable and filterable by category, month and payment method. */
const ActivityPage = () => {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { summary, provisioning, provision } = useTransactionsSummary(MAX_TRANSACTIONS);

  const [search, setSearch] = useState("");
  const [category, setCategory] = useState(ALL);
  const [month, setMonth] = useState(ALL);
  const [page, setPage] = useState(0);
  const [rowsPerPage, setRowsPerPage] = useState(25);
  // Kept in the URL so the dashboard's card can link straight to the card's transactions.
  const paid = PAID_FILTERS.includes(params.get("paid") ?? "") ? String(params.get("paid")) : ALL;

  const all = /** @type {any[]} */ (summary?.recent ?? []);
  const categories = useMemo(() => [...new Set(all.map((t) => t.category))].sort(), [all]);
  const months = useMemo(() => [...new Set(all.map((t) => t.date.slice(0, 7)))].sort().reverse(), [all]);

  const rows = useMemo(() => {
    const query = search.trim().toLowerCase();
    return all.filter((t) =>
      (category === ALL || t.category === category)
      && (month === ALL || t.date.startsWith(month))
      && (paid === ALL || (t.payment_method ?? "account") === paid)
      && (!query || [t.merchant, t.description, t.reference].some((field) => String(field).toLowerCase().includes(query))));
  }, [all, search, category, month, paid]);

  const moneyIn = rows.filter((t) => t.amount > 0).reduce((sum, t) => sum + t.amount, 0);
  const moneyOut = rows.filter((t) => t.amount < 0).reduce((sum, t) => sum + t.amount, 0);
  const onCard = rows.filter((t) => t.payment_method === "card").reduce((sum, t) => sum + t.amount, 0);

  /** Changes a filter and goes back to the first page. */
  const filter = (/** @type {() => void} */ apply) => { apply(); setPage(0); };
  const setPaid = (/** @type {string} */ value) => filter(() => {
    const next = new URLSearchParams(params);
    if (value === ALL) next.delete("paid"); else next.set("paid", value);
    setParams(next, { replace: true });
  });

  const header = (
    <>
      <Button startIcon={<ArrowBackIcon />} onClick={() => navigate(ROUTES.HOME)} color="inherit" sx={{ mb: 1, ml: -1, color: "text.secondary" }}>
        Back to dashboard
      </Button>
      <Box sx={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 2, flexWrap: "wrap", mb: 3 }}>
        <Typography variant="h4" component="h1" sx={{ fontWeight: 600, fontSize: { xs: 24, md: 30 } }}>
          Transactions
        </Typography>
        {summary && summary.total > 0 && (
          <Typography variant="body2" color="text.secondary">
            {summary.total} on record{summary.total > all.length ? `, latest ${all.length} shown` : ""}
          </Typography>
        )}
      </Box>
    </>
  );

  if (summary === null) {
    return (
      <DashboardLayout>
        {header}
        <Box sx={{ display: "grid", placeItems: "center", py: 8 }}><CircularProgress /></Box>
      </DashboardLayout>
    );
  }

  if (summary.total === 0) {
    return (
      <DashboardLayout>
        {header}
        <Paper elevation={0} sx={{ ...CARD_SX, p: 4, textAlign: "center" }}>
          <Typography sx={{ fontWeight: 600, mb: 1 }}>No transactions on record yet</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            Provision the demo data to fill your account and card with about three months of activity.
          </Typography>
          <Button variant="contained" onClick={provision} disabled={provisioning}>
            {provisioning ? "Provisioning…" : "Provision demo data"}
          </Button>
        </Paper>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      {header}

      <Box sx={{ display: "flex", gap: 2, flexWrap: "wrap", mb: 3 }}>
        <Stat label="Transactions" value={String(rows.length)} />
        <Stat label="Money in" value={formatCurrency(moneyIn)} color="success.main" />
        <Stat label="Money out" value={formatCurrency(moneyOut)} color="error.main" />
        <Stat label="Of which on the Live+ card" value={formatCurrency(onCard)} />
      </Box>

      <Paper elevation={0} sx={{ ...CARD_SX, overflow: "hidden" }}>
        <Box sx={{ display: "flex", gap: 1.5, flexWrap: "wrap", alignItems: "center", p: 2, borderBottom: 1, borderColor: "divider" }}>
          <TextField
            size="small"
            placeholder="Search merchant, description or reference"
            value={search}
            onChange={(e) => filter(() => setSearch(e.target.value))}
            sx={{ flex: "1 1 260px" }}
            slotProps={{
              input: { startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> },
              htmlInput: { "aria-label": "Search transactions" },
            }}
          />
          <TextField select size="small" label="Category" value={category} onChange={(e) => filter(() => setCategory(e.target.value))} sx={{ minWidth: 160 }}>
            <MenuItem value={ALL}>All categories</MenuItem>
            {categories.map((c) => <MenuItem key={c} value={c}>{capitalize(c)}</MenuItem>)}
          </TextField>
          <TextField select size="small" label="Month" value={month} onChange={(e) => filter(() => setMonth(e.target.value))} sx={{ minWidth: 170 }}>
            <MenuItem value={ALL}>All months</MenuItem>
            {months.map((m) => <MenuItem key={m} value={m}>{monthLabel(m)}</MenuItem>)}
          </TextField>
          <ToggleButtonGroup
            exclusive
            size="small"
            color="primary"
            value={paid}
            onChange={(_e, value) => value && setPaid(value)}
            aria-label="Paid with"
          >
            <ToggleButton value={ALL} sx={{ textTransform: "none", px: 1.5 }}>All</ToggleButton>
            <ToggleButton value="card" sx={{ textTransform: "none", px: 1.5 }}>Card</ToggleButton>
            <ToggleButton value="account" sx={{ textTransform: "none", px: 1.5 }}>Account</ToggleButton>
          </ToggleButtonGroup>
        </Box>

        <TableContainer>
          <Table size="small" aria-label="Transactions">
            <TableHead>
              <TableRow sx={{ "& th": { color: "text.secondary", fontWeight: 600, whiteSpace: "nowrap" } }}>
                <TableCell>Date</TableCell>
                <TableCell>Description</TableCell>
                <TableCell sx={{ display: { xs: "none", md: "table-cell" } }}>Category</TableCell>
                <TableCell>Paid with</TableCell>
                <TableCell align="right">Amount</TableCell>
                <TableCell align="right" sx={{ display: { xs: "none", sm: "table-cell" } }}>Balance after</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.slice(page * rowsPerPage, page * rowsPerPage + rowsPerPage).map((t) => (
                <TableRow key={t.id} hover>
                  <TableCell sx={{ ...NUM_SX, color: "text.secondary" }}>{t.date}</TableCell>
                  <TableCell sx={{ minWidth: 200 }}>
                    <Typography variant="body2" sx={{ fontWeight: 600 }}>{t.merchant}</Typography>
                    <Typography variant="caption" color="text.secondary">{t.description}</Typography>
                  </TableCell>
                  <TableCell sx={{ display: { xs: "none", md: "table-cell" } }}>{capitalize(t.category)}</TableCell>
                  <TableCell><PaymentMethodChip method={t.payment_method} /></TableCell>
                  <TableCell align="right" sx={{ ...NUM_SX, fontWeight: 600, color: t.amount < 0 ? "error.main" : "success.main" }}>
                    {formatCurrency(t.amount)}
                  </TableCell>
                  <TableCell align="right" sx={{ ...NUM_SX, color: "text.secondary", display: { xs: "none", sm: "table-cell" } }}>
                    {formatCurrency(t.balance_after)}
                  </TableCell>
                </TableRow>
              ))}
              {rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} sx={{ py: 5, textAlign: "center", color: "text.secondary" }}>
                    No transactions match these filters.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </TableContainer>
        <TablePagination
          component="div"
          count={rows.length}
          page={page}
          onPageChange={(_e, next) => setPage(next)}
          rowsPerPage={rowsPerPage}
          onRowsPerPageChange={(e) => { setRowsPerPage(Number(e.target.value)); setPage(0); }}
          rowsPerPageOptions={[25, 50, 100]}
        />
      </Paper>
    </DashboardLayout>
  );
};

export default ActivityPage;
