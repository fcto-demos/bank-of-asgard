import PropTypes from "prop-types";
import { createContext, useCallback, useState } from "react";

const BankAccountContext = createContext(/** @type {any} */ (null));

const ACCOUNT_NUMBER = "083434342982340";
const PLACEHOLDER_BALANCE = 9565.50;
// Kept in sessionStorage so the balance survives the step-up sign-in, a full redirect to the
// identity provider and back, between the transfer and its verification page.
const STORAGE_KEY = "boa.account";

/**
 * @typedef {object} StoredAccount
 * @property {number} balance What the app shows, transfers included.
 * @property {number | null} synced The last balance the transactions API reported.
 */

/** @returns {StoredAccount | null} */
const readStored = () => {
  try {
    const stored = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || "null");
    return stored && typeof stored.balance === "number" ? stored : null;
  } catch {
    return null;
  }
};

const writeStored = (/** @type {StoredAccount} */ account) => {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(account));
  } catch {
    // Storage blocked: the balance then lasts until the next reload, as before.
  }
};

/**
 * The customer's account. The balance starts as a placeholder and follows the provisioned
 * transactions once the dashboard has loaded them (see `syncBalance`); transfers then
 * subtract from it in the browser, as the transfer demo has no ledger behind it.
 *
 * @param {object} props
 * @param {import('react').ReactNode} props.children
 */
const BankAccountProvider = ({ children }) => {
  const [ account, setAccount ] = useState(
    () => /** @type {StoredAccount} */ (readStored() ?? { balance: PLACEHOLDER_BALANCE, synced: null })
  );

  const save = useCallback((/** @type {(prev: StoredAccount) => StoredAccount} */ change) => {
    setAccount((prev) => {
      const next = change(prev);
      writeStored(next);
      return next;
    });
  }, []);

  const updateBalance = useCallback((/** @type {number} */ newBalance) => {
    save((prev) => ({ ...prev, balance: newBalance }));
  }, [save]);

  // Takes the API's balance only when it changed (new data provisioned), so returning to the
  // dashboard, even after the step-up redirect, doesn't undo a transfer made since.
  const syncBalance = useCallback((/** @type {number} */ apiBalance) => {
    save((prev) => (prev.synced === apiBalance ? prev : { balance: apiBalance, synced: apiBalance }));
  }, [save]);

  const bankAccountData = { accountNumber: ACCOUNT_NUMBER, balance: account.balance };

  return (
    <BankAccountContext.Provider value={{ bankAccountData, updateBalance, syncBalance }}>
      {children}
    </BankAccountContext.Provider>
  );
};

BankAccountProvider.propTypes = {
  children: PropTypes.node,
};

export { BankAccountContext, BankAccountProvider };
