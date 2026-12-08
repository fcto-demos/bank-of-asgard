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

import { useNavigate } from "react-router";
import { Box, Button, Typography } from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import AssistantPanel from "../components/assistant/assistant-panel";
import TransactionInfoPanel from "../components/assistant/transaction-info-panel";
import { TRANSACTION_PROMPTS } from "../components/assistant/prompts";
import { ASSISTANT_TITLE } from "../util/environment-util";
import { ROUTES } from "../constants/app-constants";
import { DashboardLayout } from "./dashboard";

/** The assistant on its own page, with more room and the full list of examples. */
const TransactionsPage = () => {
  const navigate = useNavigate();

  return (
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
        {ASSISTANT_TITLE}
      </Typography>

      <Box sx={{ display: "flex", gap: 3, alignItems: "flex-start", flexWrap: "wrap" }}>
        <AssistantPanel
          subtitle="Transactions, savings goals, tax returns and branches"
          placeholder="Ask about your transactions..."
          suggestions={TRANSACTION_PROMPTS}
          height={680}
          defaultWidth={760}
        />
        <TransactionInfoPanel />
      </Box>
    </DashboardLayout>
  );
};

export default TransactionsPage;
