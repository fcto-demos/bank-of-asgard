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

import { useAsgardeo } from "@asgardeo/react";
import PropTypes from "prop-types";
import { useState, useEffect } from "react";
import axios from "axios";
import CountrySelect from "../country-select";
import { environmentConfig } from "../../util/environment-util";
import { getPasswordPolicy } from "../../api/server-configurations";
import PasswordField from "../common/password-field";
import { useSnackbar } from "notistack";

/**
 * @param {object} props
 * @param {any} props.accountType
 * @param {Array<{name: string, label?: string, placeholder?: string, type?: string, options?: string[], required?: boolean, className?: string}>} [props.extraFields]
 *   A field with `type: "select"` is a dropdown of its `options`.
 * @param {string} [props.endpoint]
 */
const SignUpForm = ({ accountType, extraFields = [], endpoint = "signup" }) => {
  const { signIn } = useAsgardeo();
  const { enqueueSnackbar } = useSnackbar();

  const [signupData, setSignupData] = useState(() => {
    const presetKey = endpoint === "business-signup" ? "business" : "personal";
    const preset = /** @type {any} */ (environmentConfig.DEMO_USERS?.[presetKey] || {});

    const initial = /** @type {any} */ ({
      firstName: preset.firstName || "",
      lastName: preset.lastName || "",
      dateOfBirth: preset.dateOfBirth || "",
      country: preset.country || "",
      username: preset.username || "",
      password: preset.password || "",
      email: preset.email || "",
      mobile: preset.mobile || "",
      accountType: accountType,
    });

    extraFields.forEach(field => {
      const value = preset[field.name] || "";
      // A preset that isn't one of a dropdown's options would be sent without being shown.
      initial[field.name] = field.type === "select" && !(field.options || []).includes(value) ? "" : value;
    });

    return initial;
  });

  const [passwordValidationRules, setPasswordValidationRules] = useState({});
  const [submitted, setSubmitted] = useState(false);
  const [isNewPasswordValid, setIsNewPasswordValid] = useState(() => {
    const presetKey = endpoint === "business-signup" ? "business" : "personal";
    return !!(environmentConfig.DEMO_USERS?.[presetKey]?.password);
  });

  useEffect(() => {
    getPasswordPolicy()
      .then((response) => {
        setPasswordValidationRules(response);
      })
      .catch((error) => {
        console.error("Error fetching password policy:", error);
      });
  }, []);

  const handleSignup = async (/** @type {React.FormEvent} */ e) => {
    e.preventDefault();
    try {
      const response = await axios.post(
        `${environmentConfig.API_SERVICE_URL}/${endpoint}`,
        signupData
      );

      if (response.status == 200) {
        if (response.data?.pending) {
          // Account creation needs approval: signing in would fail until then.
          enqueueSnackbar(response.data.message, { variant: "info", autoHideDuration: 10000 });
          setSubmitted(true);
        } else {
          signIn();
        }
      }
    } catch (error) {
      console.error(error);
      const serverError = /** @type {any} */ (error)?.response?.data?.error;
      enqueueSnackbar(
        typeof serverError === "string" ? serverError : "Something went wrong while creating account",
        { variant: "error" }
      );
    }
  };

  if (submitted) {
    return (
      <div className="contact_form-container">
        <p>
          Thank you. Your registration has been submitted and is waiting for approval. You can sign in
          as soon as it is approved.
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={handleSignup} className="contact_form-container">
      <label htmlFor="username">Username</label>
      <input
        type="text"
        placeholder="Enter a username"
        value={signupData.username}
        onChange={(e) =>
          setSignupData({ ...signupData, username: e.target.value })
        }
        required
      />

      <label htmlFor="email">Email</label>
      <input
        type="email"
        placeholder="Enter email address"
        value={signupData.email}
        onChange={(e) =>
          setSignupData({ ...signupData, email: e.target.value })
        }
        required
      />

      <label htmlFor="password">Password</label>
      <PasswordField
        name="password"
        placeholder="Enter a password"
        value={signupData.password}
        onChange={(/** @type {string} */ value) =>
          setSignupData({ ...signupData, password: value })
        }
        showPasswordValidation={true}
        passwordValidationRules={passwordValidationRules}
        onPasswordValidate={(/** @type {boolean} */ isValid) => {
          setIsNewPasswordValid(isValid);
        }}
        inputProps={{
          autoComplete: "new-password",
        }}
      />

      <div className="row">
        <div className="col-md-6">
          <label htmlFor="firstName">First Name</label>
          <input
            type="text"
            placeholder="Enter first name"
            value={signupData.firstName}
            onChange={(e) =>
              setSignupData({ ...signupData, firstName: e.target.value })
            }
            required
          />
        </div>
        <div className="col-md-6">
          <label htmlFor="lastName">Last Name</label>
          <input
            type="text"
            placeholder="Enter last name"
            value={signupData.lastName}
            onChange={(e) =>
              setSignupData({ ...signupData, lastName: e.target.value })
            }
            required
          />
        </div>
      </div>

      <label htmlFor="dateOfBirth">Date of Birth</label>
      <input
        type="date"
        placeholder="Date of Birth"
        value={signupData.dateOfBirth}
        onChange={(e) =>
          setSignupData({ ...signupData, dateOfBirth: e.target.value })
        }
        required
      />

      <label htmlFor="country">Country</label>
      <CountrySelect
        value={signupData.country}
        onChange={(/** @type {{code: string, label: string, phone: string} | ""} */ value) =>
          setSignupData({ ...signupData, country: value ? value.label : "" })
        }
      />

      <label htmlFor="mobile">Mobile Number</label>
      <input
        type="number"
        placeholder="Enter mobile"
        value={signupData.mobile}
        onChange={(e) =>
          setSignupData({ ...signupData, mobile: e.target.value })
        }
        required
      />

      {extraFields.map(field => (
        <div key={field.name} className={field.className || ""}>
          <label htmlFor={field.name}>{field.label}</label>
          {field.type === "select" ? (
            <select
              id={field.name}
              className="form-control"
              value={signupData[field.name]}
              onChange={(e) =>
                setSignupData({ ...signupData, [field.name]: e.target.value })
              }
              required={field.required || false}
            >
              <option value="" disabled>{field.placeholder}</option>
              {(field.options || []).map((option) => (
                <option key={option} value={option}>{option}</option>
              ))}
            </select>
          ) : (
            <input
              type={field.type || "text"}
              placeholder={field.placeholder}
              value={signupData[field.name]}
              onChange={(e) =>
                setSignupData({ ...signupData, [field.name]: e.target.value })
              }
              required={field.required || false}
            />
          )}
        </div>
      ))}


      <button type="submit" className={`btn ${isNewPasswordValid ? "" : "disabled" }`}>Signup</button>
    </form>
  );
};

SignUpForm.propTypes = {
  accountType: PropTypes.object.isRequired,
  extraFields: PropTypes.arrayOf(
    PropTypes.shape({
      name: PropTypes.string.isRequired,
      label: PropTypes.string,
      placeholder: PropTypes.string,
      type: PropTypes.string,
      options: PropTypes.arrayOf(PropTypes.string),
      required: PropTypes.bool,
      className: PropTypes.string,
    })
  ),
  endpoint: PropTypes.string,
};

export default SignUpForm;
