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

// Example questions shown as clickable chips under the assistant. Each list covers the
// agents that page demos: branches (MCP), transactions (OBO), savings (A2A) and tax.

/** Signed-out home page: branch questions need no sign-in, account ones ask for it. */
export const PUBLIC_PROMPTS = [
  "Avez-vous des agences sur Genève?",
  "What agencies are close to Paris?",
  "Show me my last 5 transactions",
  "How could I save $10000 in the coming year?",
];

/** Signed-in dashboard (personal and business). */
export const DASHBOARD_PROMPTS = [
  "Show me my last 5 transactions",
  "How much did I spend last month?",
  "Suggest a savings goal based on my spending",
  "Help me prepare my tax return",
  "What agencies are close to Paris?",
];

/** The Assistant page. */
export const TRANSACTION_PROMPTS = [
  "Show me my last 10 transactions",
  "Summarise my spending by category",
  "Can you do a financial check-up for me?",
  "Am I paying for any forgotten subscriptions?",
  "Help me find money I could be saving",
  "Which of my expenses are tax deductible?",
];
