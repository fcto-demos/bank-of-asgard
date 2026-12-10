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

import { useAsgardeo } from "@asgardeo/react";
import PropTypes from "prop-types";
import { useState, useEffect } from "react";
import { Link } from "react-router";
import axios from "axios";
import {
  Box,
  Button,
  CircularProgress,
  IconButton,
  InputAdornment,
  MenuItem,
  Paper,
  TextField,
  Typography,
} from "@mui/material";
import CheckCircleOutlineIcon from "@mui/icons-material/CheckCircleOutline";
import VisibilityIcon from "@mui/icons-material/Visibility";
import VisibilityOffIcon from "@mui/icons-material/VisibilityOff";
import CountrySelect from "../country-select";
import { environmentConfig } from "../../util/environment-util";
import { getPasswordPolicy } from "../../api/server-configurations";
import PasswordPolicyIndicator from "../common/password-policy-indicator";
import { useSnackbar } from "notistack";
import { CARD_SX } from "../../theme/theme";

/** @param {{ title: string, children: React.ReactNode }} props */
const FormSection = ({ title, children }) => (
  <Box component="fieldset" sx={{ border: 0, p: 0, m: 0, minWidth: 0 }}>
    <Typography
      component="legend"
      variant="overline"
      sx={{ color: "text.secondary", fontWeight: 700, letterSpacing: ".1em", mb: 1.5, float: "none", width: "auto", fontSize: 12 }}
    >
      {title}
    </Typography>
    <Box sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" }, gap: 2 }}>
      {children}
    </Box>
  </Box>
);

FormSection.propTypes = {
  title: PropTypes.string.isRequired,
  children: PropTypes.node,
};

/** Spans both columns of a FormSection. */
const FULL = { gridColumn: "1 / -1" };

/**
 * @param {object} props
 * @param {any} props.accountType
 * @param {Array<{name: string, label?: string, placeholder?: string, type?: string, options?: string[], required?: boolean, helperText?: string}>} [props.extraFields]
 *   A field with `type: "select"` is a dropdown of its `options`. They come first, under "Your business".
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
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [submitting, setSubmitting] = useState(false);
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

  /** @param {string} name */
  const bind = (name) => ({
    name,
    value: signupData[name],
    onChange: (/** @type {React.ChangeEvent<HTMLInputElement>} */ e) =>
      setSignupData({ ...signupData, [name]: e.target.value }),
  });

  const handleSignup = async (/** @type {React.FormEvent} */ e) => {
    e.preventDefault();
    if (!isNewPasswordValid || submitting) {
      return;
    }
    setSubmitting(true);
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
    } finally {
      setSubmitting(false);
    }
  };

  if (submitted) {
    return (
      <Paper elevation={0} sx={{ ...CARD_SX, p: { xs: 3, md: 5 }, textAlign: "center" }}>
        <CheckCircleOutlineIcon sx={{ fontSize: 56, color: "success.main", mb: 1.5 }} />
        <Typography variant="h5" component="h2" sx={{ mb: 1 }}>Registration received</Typography>
        <Typography sx={{ color: "text.secondary", maxWidth: 420, mx: "auto", mb: 3 }}>
          Your registration has been submitted and is waiting for approval. You can sign in as soon as
          it is approved.
        </Typography>
        <Button component={Link} to="/" variant="outlined">Back to home</Button>
      </Paper>
    );
  }

  return (
    <Paper
      component="form"
      onSubmit={handleSignup}
      elevation={0}
      sx={{ ...CARD_SX, p: { xs: 3, md: 4 }, display: "flex", flexDirection: "column", gap: 3.5 }}
    >
      <Box>
        <Typography variant="h5" component="h2">Your details</Typography>
        <Typography variant="body2" sx={{ color: "text.secondary", mt: 0.5 }}>
          All fields are required unless marked optional.
        </Typography>
      </Box>

      {extraFields.length > 0 && (
        <FormSection title="Your business">
          {extraFields.map(field => field.type === "select" ? (
            <TextField
              key={field.name}
              select
              label={field.label}
              required={field.required || false}
              helperText={field.helperText}
              sx={FULL}
              {...bind(field.name)}
            >
              {(field.options || []).length === 0 && (
                <MenuItem value="" disabled>{field.placeholder}</MenuItem>
              )}
              {(field.options || []).map((option) => (
                <MenuItem key={option} value={option}>{option}</MenuItem>
              ))}
            </TextField>
          ) : (
            <TextField
              key={field.name}
              type={field.type || "text"}
              label={field.label}
              placeholder={field.placeholder}
              required={field.required || false}
              helperText={field.helperText}
              sx={FULL}
              {...bind(field.name)}
            />
          ))}
        </FormSection>
      )}

      <FormSection title="Sign-in details">
        <TextField label="Username" required autoComplete="username" {...bind("username")} />
        <TextField label="Email" type="email" required autoComplete="email" {...bind("email")} />
        <Box sx={FULL}>
          <TextField
            label="Password"
            type={passwordVisible ? "text" : "password"}
            required
            fullWidth
            autoComplete="new-password"
            {...bind("password")}
            slotProps={{
              input: {
                endAdornment: (
                  <InputAdornment position="end">
                    <IconButton
                      edge="end"
                      aria-label={passwordVisible ? "Hide password" : "Show password"}
                      onClick={() => setPasswordVisible(!passwordVisible)}
                    >
                      {passwordVisible ? <VisibilityOffIcon /> : <VisibilityIcon />}
                    </IconButton>
                  </InputAdornment>
                ),
              },
            }}
          />
          <Box className="signup-password-policy" sx={{ mt: 1 }}>
            <PasswordPolicyIndicator
              password={signupData.password}
              onPasswordValidate={(/** @type {boolean} */ isValid) => setIsNewPasswordValid(isValid)}
              {...passwordValidationRules}
            />
          </Box>
        </Box>
      </FormSection>

      <FormSection title="About you">
        <TextField label="First name" required autoComplete="given-name" {...bind("firstName")} />
        <TextField label="Last name" required autoComplete="family-name" {...bind("lastName")} />
        <TextField
          label="Date of birth"
          type="date"
          required
          autoComplete="bday"
          {...bind("dateOfBirth")}
          slotProps={{ inputLabel: { shrink: true } }}
        />
        <TextField
          label="Mobile number"
          type="tel"
          required
          autoComplete="tel"
          {...bind("mobile")}
        />
        <Box sx={FULL}>
          <CountrySelect
            label="Country (optional)"
            value={signupData.country}
            onChange={(/** @type {{code: string, label: string, phone: string} | ""} */ value) =>
              setSignupData({ ...signupData, country: value ? value.label : "" })
            }
          />
        </Box>
      </FormSection>

      <Box>
        <Button
          type="submit"
          variant="contained"
          size="large"
          fullWidth
          disabled={!isNewPasswordValid || submitting}
          startIcon={submitting ? <CircularProgress size={18} color="inherit" /> : undefined}
        >
          {submitting ? "Creating your account…" : "Create account"}
        </Button>
        <Typography variant="caption" component="p" sx={{ color: "text.secondary", mt: 1.5, textAlign: "center" }}>
          Once your account is created, you sign in with Choreo Identity Server.
        </Typography>
      </Box>
    </Paper>
  );
};

SignUpForm.propTypes = {
  accountType: PropTypes.string.isRequired,
  extraFields: PropTypes.arrayOf(
    PropTypes.shape({
      name: PropTypes.string.isRequired,
      label: PropTypes.string,
      placeholder: PropTypes.string,
      type: PropTypes.string,
      options: PropTypes.arrayOf(PropTypes.string),
      required: PropTypes.bool,
      helperText: PropTypes.string,
    })
  ),
  endpoint: PropTypes.string,
};

export default SignUpForm;
