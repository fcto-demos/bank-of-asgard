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

import { useState, useEffect } from "react";
import PropTypes from "prop-types";
import { useAsgardeo } from "@asgardeo/react";
import { useSnackbar } from "notistack";
import { Box, Button, TextField } from "@mui/material";
import CountrySelect from "../country-select";
import { environmentConfig } from "../../util/environment-util";

/**
 * @param {object} props
 * @param {any} props.userInfo
 * @param {() => void} props.onUpdateSuccess
 * @param {() => void} props.onCancel
 */
const EditProfile = ({ userInfo, onUpdateSuccess, onCancel }) => {
  const { enqueueSnackbar } = useSnackbar();

  const { http } = useAsgardeo();

  const [ formData, setFormData ] = useState({
    givenName: "",
    familyName: "",
    dob: "",
    email: "",
    mobile: "",
    country: ""
  });

  const request = (/** @type {object} */ requestConfig) =>
    http.request(requestConfig)
      .then(response => ({
        ...response,
        data: typeof response.data === "string" ? JSON.parse(response.data) : response.data,
      }))
      .catch(error => error);

  useEffect(() => {
    if (userInfo) {
      setFormData({
        givenName: userInfo.givenName || "",
        familyName: userInfo.familyName || "",
        dob: userInfo.birthdate || "",
        email: userInfo.email || "",
        mobile: userInfo.mobile || "",
        country: userInfo.country || ""
      });
    }
  }, [ userInfo ]);

  const handleSubmit = async (/** @type {React.FormEvent} */ e) => {

    e.preventDefault();

    try {
      const operations = [];
      // Add updated values to the PATCH request only if they are modified
      const valuePayload = /** @type {any} */ ({});

      if (formData.givenName.trim() !== "" || formData.familyName.trim() !== "") {
          valuePayload.name = {};
          if (formData.givenName.trim() !== "") valuePayload.name.givenName = formData.givenName;
          if (formData.familyName.trim() !== "") valuePayload.name.familyName = formData.familyName;
      }

      if (formData.email.trim() !== "") {
        valuePayload.emails = [formData.email];
      }

      if (formData.mobile.trim() !== "") {
        valuePayload.phoneNumbers = [{ type: "mobile", value: formData.mobile }];
      }

      const scimWso2Schema = /** @type {any} */ ({});
      if (formData.dob.trim() !== "") {
        scimWso2Schema.dateOfBirth = formData.dob;
      }
      if (formData.country.trim() !== "") {
        scimWso2Schema.country = formData.country;
      }
      if (Object.keys(scimWso2Schema).length > 0) {
        valuePayload["urn:scim:wso2:schema"] = scimWso2Schema;
      }

      if (Object.keys(valuePayload).length > 0) {
        operations.push({ op: "replace", value: valuePayload });
      }

      // If no fields were updated, return early
      if (operations.length === 0) {
        enqueueSnackbar("No fields were updated", { variant: "info" });
        return;
      }

      const payload = {
        schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
        Operations: operations,
      };

      const response = await request({
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/scim+json"
        },
        method: "PATCH",
        data: payload,
        url: `${environmentConfig.IDP_BASE_URL}/scim2/Me`
      });

      if (response.status == 200) {
        enqueueSnackbar("Profile updated successfully", { variant: "success" });
        onUpdateSuccess();
      }
    } catch (error) {
      enqueueSnackbar("Something went wrong while updating profile", { variant: "error" });
      console.error(error);
    }
  };

  const field = (/** @type {keyof typeof formData} */ name) => ({
    name,
    value: formData[name],
    onChange: (/** @type {React.ChangeEvent<HTMLInputElement>} */ e) => setFormData({ ...formData, [name]: e.target.value }),
    fullWidth: true,
  });

  return (
    <Box component="form" onSubmit={handleSubmit} sx={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <Box sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" }, gap: 2 }}>
        <TextField label="First name" autoComplete="given-name" {...field("givenName")} />
        <TextField label="Last name" autoComplete="family-name" {...field("familyName")} />
      </Box>
      <TextField label="Date of birth" type="date" slotProps={{ inputLabel: { shrink: true } }} {...field("dob")} />
      <TextField label="Email" type="email" autoComplete="email" {...field("email")} />
      <TextField label="Mobile" type="tel" autoComplete="tel" {...field("mobile")} />
      <CountrySelect
        label="Country"
        value={formData.country}
        onChange={(/** @type {{code: string, label: string, phone: string} | ""} */ value) => setFormData({ ...formData, country: value ? value.label : "" })} />
      <Box sx={{ display: "flex", gap: 1, mt: 1 }}>
        <Button type="submit" variant="contained">Save changes</Button>
        <Button type="button" variant="outlined" color="inherit" onClick={onCancel} sx={{ borderColor: "divider" }}>Cancel</Button>
      </Box>
    </Box>
  );
}

EditProfile.propTypes = {
  userInfo: PropTypes.object.isRequired,
  onUpdateSuccess: PropTypes.func.isRequired,
  onCancel: PropTypes.func.isRequired
};

export default EditProfile;
