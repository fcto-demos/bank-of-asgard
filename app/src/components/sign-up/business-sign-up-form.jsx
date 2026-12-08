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

import PropTypes from "prop-types";
import { useEffect, useState } from "react";
import axios from "axios";
import { useSnackbar } from "notistack";
import SignUpForm from "./sign-up-form";
import { environmentConfig } from "../../util/environment-util";

/**
 * Registration for an existing business: the bank creates the businesses, and the customer
 * picks theirs. They join it as a Member; a business administrator can give them another role.
 *
 * @param {object} props
 * @param {string} props.accountType
 */
const BusinessSignUpForm = ({ accountType } )  => {
  const { enqueueSnackbar } = useSnackbar();
  const [businesses, setBusinesses] = useState(/** @type {string[] | null} */ (null));

  useEffect(() => {
    axios.get(`${environmentConfig.API_SERVICE_URL}/businesses`)
      .then((response) => setBusinesses(response.data?.businesses ?? []))
      .catch(() => {
        setBusinesses([]);
        enqueueSnackbar("Could not load the list of businesses", { variant: "error" });
      });
  }, []);

  if (businesses === null) {
    return null;
  }

  return (
    <SignUpForm
        accountType={ accountType }
        extraFields={[
            {
              name: "businessName",
              label: "Business",
              placeholder: businesses.length ? "Select your business" : "No businesses available",
              type: "select",
              options: businesses,
              required: true,
            },
        ]}
        endpoint="business-signup"
    />
  );
};

BusinessSignUpForm.propTypes = {
  accountType: PropTypes.string.isRequired,
};

export default BusinessSignUpForm;
