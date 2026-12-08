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

// Example questions shown as clickable chips under the assistant. These are the lists the app
// had before the face-lift, word for word; edit them here to change what each page suggests.

/** Public home page (signed out): branch questions need no sign-in, account ones ask for it. */
export const PUBLIC_PROMPTS = [
  "Avez-vous des agences sur Genève?",
  "What agencies are close to Paris?",
  "Show me my last 5 transactions",
  "How much did I spend last month?",
  "Were there any transfers in the past 30 days?",
  "Can you do a financial check-up for me?",
  "Suggest a savings goal based on my spending",
  "How could I save $10000 in the coming year?",
];

/** The Assistant page and the personal dashboard. */
export const TRANSACTION_PROMPTS = [
  "Show me my last 10 transactions",
  "How much did I spend on dining last month?",
  "What were my largest purchases in January?",
  "Summarise my spending by category",
  "Can you do a financial check-up for me?",
  "Am I paying for any forgotten subscriptions?",
  "Help me find money I could be saving",
  "Help me prepare my tax return",
  "Which of my expenses are tax deductible?",
];

/** Business customers: members, and the Overview tab for administrators. */
export const BUSINESS_PROMPTS = [
  "Show me my last 10 transactions",
  "How much did I spend on dining last month?",
  "What were my largest purchases in January?",
  "Summarise my spending by category",
  "Were there any transfers in the past 30 days?",
];
