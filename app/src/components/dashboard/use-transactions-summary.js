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

import { useContext, useEffect, useState } from "react";
import { useAsgardeo } from "@asgardeo/react";
import { BankAccountContext } from "../../context/bank-account-provider";
import { environmentConfig } from "../../util/environment-util";

/**
 * @typedef {object} TransactionsSummary
 * @property {number} total Transactions on file.
 * @property {any[]} recent The latest few, most recent first.
 * @property {number | null} [balance] Account balance after the latest transaction.
 * @property {number | null} [card_balance] What the last 30 days of card purchases owe (negative).
 */

const EMPTY = /** @type {TransactionsSummary} */ ({ total: 0, recent: [], balance: null, card_balance: null });

/**
 * The customer's provisioned transactions as the dashboard shows them, and a way to provision
 * demo data. The account balance in `BankAccountContext` follows the summary.
 *
 * @param {number} [limit] How many of the latest transactions to load (the server caps it at 500).
 * @returns {{ summary: TransactionsSummary | null, provisioning: boolean, provision: () => void }}
 *   `summary` is `null` while loading.
 */
const useTransactionsSummary = (limit = 5) => {
  const { getAccessToken } = useAsgardeo();
  const { syncBalance } = useContext(BankAccountContext);
  const [summary, setSummary] = useState(/** @type {TransactionsSummary | null} */ (null));
  const [provisioning, setProvisioning] = useState(false);

  const load = () =>
    getAccessToken()
      .then((token) =>
        fetch(`${environmentConfig.API_SERVICE_URL}/transactions-summary?limit=${limit}`, {
          headers: { Authorization: `Bearer ${token}` },
        })
      )
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((/** @type {Partial<TransactionsSummary>} */ data) => {
        // Normalised so the cards can rely on total and recent being there.
        setSummary({
          total: typeof data?.total === "number" ? data.total : 0,
          recent: Array.isArray(data?.recent) ? data.recent : [],
          balance: typeof data?.balance === "number" ? data.balance : null,
          card_balance: typeof data?.card_balance === "number" ? data.card_balance : null,
        });
        if (typeof data?.balance === "number") syncBalance(data.balance);
      })
      .catch(() => setSummary(EMPTY));

  // Once per visit to the dashboard (the SDK's functions aren't guaranteed stable).
  useEffect(() => { load(); }, []);

  const provision = () => {
    setProvisioning(true);
    getAccessToken()
      .then((token) =>
        fetch(`${environmentConfig.API_SERVICE_URL}/reprovision`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        })
      )
      .then(() => load())
      .catch(() => {})
      .finally(() => setProvisioning(false));
  };

  return { summary, provisioning, provision };
};

export default useTransactionsSummary;
