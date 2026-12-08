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

import { useState } from "react";
import PropTypes from "prop-types";
import { useAsgardeo } from "@asgardeo/react";
import { useSnackbar } from "notistack";
import Modal from "../common/modal";
import { closeAccount, closeBusinessAccount } from "../../api/profile";

/**
 * Confirms and closes the customer's account, then signs them out. Opened from the user menu.
 * For a business customer it closes the business account instead (business administrators);
 * without the business's name it refuses, and never falls back to closing the user's own account.
 *
 * @param {object} props
 * @param {boolean} props.open
 * @param {() => void} props.onClose
 * @param {boolean} [props.isBusiness]
 * @param {string} [props.businessName] Required when `isBusiness`.
 */
const CloseAccountDialog = ({ open, onClose, isBusiness = false, businessName }) => {
  const { signOut, getAccessToken } = useAsgardeo();
  const { enqueueSnackbar } = useSnackbar();
  const [isSuccessModalOpen, setIsSuccessModalOpen] = useState(false);

  const handleAccountClose = async () => {
    try {
      onClose();
      if (isBusiness && !businessName) {
        throw new Error("No business name: refusing to close an account");
      }
      const token = await getAccessToken();
      const response = isBusiness && businessName
        ? await closeBusinessAccount(businessName, token)
        : await closeAccount(token);

      if (response.status == 200) {
        setIsSuccessModalOpen(true);
      }
    } catch (err) {
      console.error("Error Closing Account:", err);
      enqueueSnackbar("Something went wrong while closing account", {
        variant: "error",
      });
    }
  };

  const onSuccessModalClose = () => {
    setIsSuccessModalOpen(false);
    signOut();
  };

  return (
    <>
      <Modal
        isOpen={open}
        handleClose={onClose}
        primaryActionText={isBusiness ? "Close business account" : "Close account"}
        primaryActionHandler={() => handleAccountClose()}
        secondaryActionText="Cancel"
        secondaryActionHandler={onClose}
        destructive
        title="Are you sure?"
        message={
          isBusiness
            ? `Closing ${businessName || "your business"} cannot be undone. All business and user information will be lost.`
            : "Closing your account cannot be undone. Please visit your nearest branch if you change your mind."
        }
      />
      <Modal
        isOpen={isSuccessModalOpen}
        handleClose={() => onSuccessModalClose()}
        title="Account closed"
        message="Your account has been closed successfully. You will be signed out."
        primaryActionText="OK"
        primaryActionHandler={() => onSuccessModalClose()}
      />
    </>
  );
};

CloseAccountDialog.propTypes = {
  open: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  isBusiness: PropTypes.bool,
  businessName: PropTypes.string,
};

export default CloseAccountDialog;
