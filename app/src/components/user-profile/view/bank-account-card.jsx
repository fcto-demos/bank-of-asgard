/**
 * Copyright (c) 2025, WSO2 LLC. (https://www.wso2.com).
 *
 * WSO2 LLC. licenses this file to you under the Apache License,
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

import { formatCurrency } from "../../../util/string-util";
import { useNavigate } from "react-router";
import { ROUTES } from "../../../constants/app-constants";
import { useContext, useEffect, useState } from "react";
import { BankAccountContext } from "../../../context/bank-account-provider";
import { useAsgardeo } from "@asgardeo/react";
import { ASSISTANT_TITLE, environmentConfig } from "../../../util/environment-util";
import useDigestSubscription from "../../digest/use-digest-subscription";

/**
 * What the profile card says about the Daily digest, by subscription status.
 * @type {Record<string, { text: string, button: string, color?: string }>}
 */
const DIGEST_STATUS = {
  active: { text: "Active", button: "Open your digests", color: "#2e7d32" },
  paused: { text: "Paused: no digests until you resume it.", button: "Manage" },
  pending_consent: { text: "Waiting for your consent to read your spending summary.", button: "Finish setup" },
  needs_reconsent: {
    text: "Access expired: the agent can no longer read your spending summary, so your digests have stopped.",
    button: "Renew access",
    color: "#c62828",
  },
};

const BankAccountCard = () => {
  const initialCreditCardState = {
    cardNumber: "4574-3434-2984-2365",
    balance: -45600.67,
  };

  const navigate = useNavigate();
  const { bankAccountData } = useContext(BankAccountContext);
  const { getAccessToken } = useAsgardeo();
  const [txnSummary, setTxnSummary] = useState(/** @type {any} */ (null));
  const [provisioning, setProvisioning] = useState(false);
  const { subscription } = useDigestSubscription();
  const digestStatus = subscription ? DIGEST_STATUS[subscription.status] : undefined;

  const loadSummary = () =>
    getAccessToken()
      .then((token) =>
        fetch(`${environmentConfig.API_SERVICE_URL}/transactions-summary`, {
          headers: { Authorization: `Bearer ${token}` },
        })
      )
      .then((res) => res.json())
      .then((data) => setTxnSummary(data))
      .catch(() => setTxnSummary({ total: 0, recent: [], monthly_counts: {} }));

  useEffect(() => { loadSummary(); }, []);

  const handleReprovision = () => {
    setProvisioning(true);
    getAccessToken()
      .then((token) =>
        fetch(`${environmentConfig.API_SERVICE_URL}/reprovision`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        })
      )
      .then(() => loadSummary())
      .catch(() => {})
      .finally(() => setProvisioning(false));
  };

  return (
    <div
      className="detail-box user-profile"
      style={{ marginTop: "0", height: "100%" }}
    >
      <div className="contact_section">
        <div className="contact_form-container profile-edit">
          <h5>Account Details</h5>
          <ul className="accounts-list">
            <li>
              <div className="row">
                <div className="col-md-8">
                  <h6>Savings Account</h6>
                  <span>
                    <i className="fa fa-money" aria-hidden="true"></i>
                    {bankAccountData.accountNumber}
                  </span>
                </div>
                <div className="col-md-4">
                  {formatCurrency(bankAccountData.balance)}
                </div>
              </div>
            </li>
            <li>
              <div className="row">
                <div className="col-md-8">
                  <h6>Live+ Credit Card</h6>
                  <span>
                    <i className="fa fa-credit-card" aria-hidden="true"></i>{" "}
                    {initialCreditCardState.cardNumber}
                  </span>
                </div>
                <div className="col-md-4">
                  {formatCurrency(initialCreditCardState.balance)}
                </div>
              </div>
            </li>
          </ul>

          <div className="form-buttons">
            <button className="edit-button" onClick={() => navigate(ROUTES.FUND_TRANSFER)}>Make a transfer</button>
          </div>

          <hr />

          <ul className="account-options-list">
            <li className="disabled">
              <i className="fa fa-file-text" aria-hidden="true"></i>
              <span>Balance Statement</span>
            </li>
            <li className="disabled">
              <i className="fa fa-credit-card" aria-hidden="true"></i>
              <span>Request Credit Card</span>
            </li>
            <li className="disabled">
              <i className="fa fa-exchange" aria-hidden="true"></i>
              <span>Request a Loan</span>
            </li>
            <li className="disabled">
              <i className="fa fa-heart" aria-hidden="true"></i>
              <span>Credit Limit Increase</span>
            </li>
          </ul>

          <hr />
          <h5>Recent Transactions</h5>
          {txnSummary === null ? (
            <p style={{ fontSize: "13px", color: "#999", margin: "6px 0 10px" }}>Loading...</p>
          ) : txnSummary.total === 0 ? (
            <div style={{ margin: "6px 0 10px" }}>
              <p style={{ fontSize: "13px", color: "#c88", marginBottom: "8px" }}>No transactions provisioned yet.</p>
              <button
                onClick={handleReprovision}
                disabled={provisioning}
                style={{
                  background: "none", border: "none", padding: 0,
                  fontSize: "12px", color: provisioning ? "#bbb" : "#aaa",
                  cursor: provisioning ? "default" : "pointer",
                  textDecoration: "underline",
                }}
              >
                {provisioning ? "Provisioning…" : "Provision demo data"}
              </button>
            </div>
          ) : (
            <>
              <p style={{ fontSize: "13px", color: "#666", marginBottom: "8px" }}>
                {txnSummary.total} transactions on file
              </p>
              <ul className="accounts-list" style={{ marginBottom: "10px" }}>
                {txnSummary.recent.map((/** @type {any} */ t) => (
                  <li key={t.id}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <div>
                        <span style={{ fontSize: "12px", color: "#888" }}>{t.date}</span>
                        <span style={{ fontSize: "13px", marginLeft: "8px" }}>{t.merchant}</span>
                      </div>
                      <span style={{ fontSize: "13px", fontWeight: 500, color: t.amount < 0 ? "#c00" : "#2a7" }}>
                        {formatCurrency(t.amount)}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}

          <hr />
          <h5>{ASSISTANT_TITLE}</h5>
          <p style={{ fontSize: "14px", color: "#666", marginBottom: "10px" }}>
            Review your transaction history and get AI-powered spending insights.
          </p>
          <div className="form-buttons">
            <button className="edit-button" onClick={() => navigate(ROUTES.TRANSACTIONS)}>
              Chat with {environmentConfig.AGENT_NAME}
            </button>
          </div>

          <hr />
          <h5>Daily spending digest</h5>
          <p style={{ fontSize: "14px", color: "#666", marginBottom: "10px" }}>
            An agent that summarises your last 7 days of spending, by category, every day.
          </p>
          {digestStatus && subscription && (
            <p style={{ fontSize: "14px", color: digestStatus.color ?? "#666", fontWeight: digestStatus.color ? 600 : 400, marginBottom: "10px" }}>
              {subscription.status === "active"
                ? `Active: every day at ${subscription.runTime} (${subscription.timeZone}).`
                : digestStatus.text}
            </p>
          )}
          <div className="form-buttons">
            <button className="edit-button" onClick={() => navigate(ROUTES.DIGEST)}>
              {digestStatus?.button ?? "Set up your digest"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default BankAccountCard;
