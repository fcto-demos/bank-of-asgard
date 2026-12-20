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

import express from "express";
import rateLimit from "express-rate-limit";
import cors from "cors";
import axios from "axios";
import pino from "pino";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

import { getAccessToken, getProvisioningToken, requireBearer } from "./middleware/auth.js";
import { syncAgents, syncCustomer } from "./moesif.js";
import { addUserToRole, assertBusinessAdmin, assignUserToOrgRole, BUSINESS_JOIN_ROLE, changeUserOrgRole, ForbiddenError, getBusinessRole, getOrganization, getOrganizationId, getRoleIdByName, listBusinesses, shareUserWithBusiness, waitForUserInOrganization } from "./controllers/business.js";
import { agent, IDP_BASE_URL, IDP_BASE_URL_SCIM2, GEO_API_KEY, HOST, PORT, TRANSACTIONS_API_URL, TRUST_PROXY, USER_STORE_NAME, TRANSACTIONS_ROLE_NAME, TAXPAYER_ROLE_NAME, VITE_REACT_APP_CLIENT_BASE_URL } from "./config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Repo root — same file transactions-agent/app/audit_log.py and savings-goals-agent/
// audit_log.py both append to.
const TOKEN_AUDIT_LOG_PATH = path.join(__dirname, "..", ".demo-logs", "token-audit.jsonl");
// /token-audit only reads the newest part of the log, so its cost stays bounded no matter
// how large the file has grown (the writers also rotate it — see audit_log.py).
const TOKEN_AUDIT_TAIL_BYTES = 5 * 1024 * 1024;

const corsOptions = {
  origin: [VITE_REACT_APP_CLIENT_BASE_URL],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "Access-Control-Allow-Methods",
    "Access-Control-Request-Headers",
  ],
  credentials: true,
  enablePreflight: true,
};

const app = express();

// Behind the DigitalOcean load balancer every request arrives from the LB's address, so
// rate limits need the client IP from X-Forwarded-For. Only trust that header when told
// to (TRUST_PROXY=1): reachable directly, a client could set it to anything.
if (TRUST_PROXY) {
  app.set("trust proxy", TRUST_PROXY);
}

const logger = pino({
  level: process.env.LOG_LEVEL || "debug",
  // The debug request log below includes bodies — keep sign-up/password-change
  // passwords of public visitors out of the journal.
  redact: ["body.password", "body.currentPassword", "body.newPassword"],
});

// Public demo: cap how fast one client can hit the server overall, and much harder on
// the routes that create IDP users or spend the geolocation API key.
const limiterDefaults = { standardHeaders: "draft-8", legacyHeaders: false };
const generalLimiter = rateLimit({ ...limiterDefaults, windowMs: 60 * 1000, limit: 300 });
const signupLimiter = rateLimit({ ...limiterDefaults, windowMs: 60 * 60 * 1000, limit: 10 });
const riskLimiter = rateLimit({ ...limiterDefaults, windowMs: 60 * 1000, limit: 30 });
const businessesLimiter = rateLimit({ ...limiterDefaults, windowMs: 60 * 1000, limit: 30 });

app.use(generalLimiter);
app.use(cors(corsOptions));
app.options("*", cors(corsOptions));
app.use(express.json());

// logger middleware.
app.use((req, res, next) => {
  logger.debug({
    method: req.method,
    path: req.path,
    query: req.query,
    body: req.body,
  });
  next();
});

app.get("/health", (req, res) => {
  res.json({ status: "OK" });
});

async function createUser(userData) {
  const {
    username,
    password,
    email,
    firstName,
    lastName,
    country,
    accountType,
    businessName,
    dateOfBirth,
    mobile,
  } = userData;
  logger.info({ username, accountType, email, businessName  }, "createUser: starting");

  const token = await getAccessToken();
  logger.debug("createUser: access token acquired");

  const scimUrl = `${IDP_BASE_URL_SCIM2}/Users`;
  logger.debug({ url: scimUrl, username, accountType }, "createUser: calling SCIM2 Users API");

  const response = await axios.post(
    scimUrl,
    {
      schemas: [],
      userName: `${USER_STORE_NAME}/${USER_STORE_NAME === "DEFAULT" ? email : username}`,
      password: password,
      emails: [
        {
          value: email,
          primary: true,
        },
      ],
      name: {
        givenName: firstName,
        familyName: lastName,
      },
      "urn:scim:wso2:schema": {
        country: country,
        dateOfBirth: dateOfBirth,
      },
      phoneNumbers: [
        {
          type: "mobile",
          value: mobile,
        },
      ],
      "urn:scim:schemas:extension:custom:User": {
        accountType: accountType,
        ...(businessName ? { businessName } : {}),
      },
    },
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      httpsAgent: agent,
    }
  );
  logger.info({ userId: response.data?.id, username, status: response.status }, "createUser: user created successfully");
  return response;
};

// Roles every new user gets: reading their transactions (BOA-Agent-Assistant) and filing their tax
// return (BOA-BackEnd-Tax). Each is assigned on its own, so a missing role doesn't block the other.
const assignSignupRoles = async (userId, route) => {
  for (const roleName of [TRANSACTIONS_ROLE_NAME, TAXPAYER_ROLE_NAME].filter(Boolean)) {
    try {
      const roleId = await getRoleIdByName(roleName);
      await addUserToRole(roleId, userId);
      logger.info({ userId, roleName }, `${route}: user assigned to role`);
    } catch (roleError) {
      logger.error({
        userId,
        roleName,
        message: roleError.message,
        status: roleError.response?.status,
        detail: roleError.response?.data,
      }, `${route}: failed to assign role`);
    }
  }
};

// Account creation may need approval (an IS workflow on Add User): IS then answers 202 and
// creates the user only once someone approves. So signup only creates the user; the rest (signup
// roles, demo transactions, joining the business) happens at the first sign-in, in
// /complete-signup, whether or not approval was needed.
const signupAnswer = (response, accountLabel) => {
  const pending = response.status === 202;
  return {
    message: pending
      ? `${accountLabel} registration submitted. You can sign in once it is approved.`
      : `${accountLabel} registered successfully`,
    pending,
  };
};

const sendSignupError = (res, error, route) => {
  const asgardeoError = error.response?.data;
  logger.error({ status: error.response?.status, asgardeoError, message: error.message }, `${route} failed`);
  res.status(error.response?.status || 400).json({ error: asgardeoError || error.message || "Signup failed" });
};

app.post("/signup", signupLimiter, async (req, res) => {
  try {
    const response = await createUser(req.body);
    res.json(signupAnswer(response, "Account"));
  } catch (error) {
    sendSignupError(res, error, "POST /signup");
  }
});

// The businesses a customer can register for, for the signup form. Public (the form is shown
// before sign-in), so it answers names only.
app.get("/businesses", businessesLimiter, async (req, res) => {
  try {
    const businesses = await listBusinesses();
    res.json({ businesses: businesses.map((business) => business.name).sort((x, y) => x.localeCompare(y)) });
  } catch (error) {
    logger.error({ status: error.response?.status, message: error.message }, "GET /businesses failed");
    res.status(502).json({ error: "Could not load the businesses" });
  }
});

// Registers a customer for an existing business (created by the bank in the console). They join
// it, as a Member, at their first sign-in (/complete-signup).
app.post("/business-signup", signupLimiter, async (req, res) => {
  try {
    const { businessName, username } = req.body;
    logger.info({ businessName, username }, "POST /business-signup: started");
    try {
      await getOrganizationId(businessName);
    } catch (error) {
      if (error instanceof ForbiddenError) {
        return res.status(400).json({ error: "Unknown business" });
      }
      throw error;
    }
    const response = await createUser(req.body);
    res.json(signupAnswer(response, "Business account"));
  } catch (error) {
    sendSignupError(res, error, "POST /business-signup");
  }
});

// Finishes a signup at the user's first sign-in: the signup roles, demo transactions for personal
// customers, and joining their business for business customers. It runs once: the signup role
// TRANSACTIONS_ROLE_NAME, which users can't give themselves, marks it done, and is assigned last
// so that a failed run is retried at the next sign-in.
app.post("/complete-signup", requireBearer, async (req, res) => {
  const route = "POST /complete-signup";
  try {
    const me = await axios.get(`${IDP_BASE_URL_SCIM2}/Me`, {
      headers: { Authorization: `Bearer ${req.token}`, Accept: "application/scim+json" },
      httpsAgent: agent,
    });
    const user = me.data;
    // Every sign-in refreshes the user's Moesif profile (name, country, team, account
    // type), so the gateway analytics name them. Not awaited: it never delays sign-in.
    void syncCustomer(user, logger);
    if ((user.roles || []).some((role) => role.display === TRANSACTIONS_ROLE_NAME)) {
      return res.json({ completed: false });
    }
    const custom = user["urn:scim:schemas:extension:custom:User"] || {};
    logger.info({ userId: user.id, accountType: custom.accountType }, `${route}: finishing signup`);

    if (custom.accountType === "Business" && custom.businessName) {
      const organizationId = await getOrganizationId(custom.businessName);
      await shareUserWithBusiness(user.id, organizationId, BUSINESS_JOIN_ROLE);
      const orgUser = await waitForUserInOrganization(organizationId, user.userName);
      logger.info({ organizationId, orgUserId: orgUser.id, role: BUSINESS_JOIN_ROLE }, `${route}: user added to the business`);
    } else {
      try {
        const token = await getProvisioningToken();
        await axios.post(
          `${TRANSACTIONS_API_URL}/admin/provision`,
          { user_sub: user.id },
          { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }
        );
        logger.info({ userId: user.id }, `${route}: transactions provisioned`);
      } catch (provisionError) {
        logger.warn({ userId: user.id, message: provisionError.message }, `${route}: failed to provision transactions`);
      }
    }

    await assignSignupRoles(user.id, route);
    res.json({ completed: true });
  } catch (error) {
    logger.error({ status: error.response?.status, message: error.message }, `${route} failed`);
    res.status(502).json({ error: "Could not finish setting up your account" });
  }
});

// IP geolocation request
app.post("/risk", riskLimiter, async (req, res) => {
  try {
    let { ip, country } = req.body;

    if (!ip || !country) {
      return res
        .status(400)
        .json({ error: "IP address and country name are required" });
    }
    
    // Call the IP Geolocation API
    const response = await axios.get(
      `https://api.ipgeolocation.io/ipgeo?apiKey=${GEO_API_KEY}&ip=${ip}&fields=country_name`
    );

    const country_name = response.data.country_name;
    // Determine risk based on country code
    const hasRisk = country_name !== country;
    console.log("This country shows risk: " + hasRisk);
    res.json({ hasRisk });
  } catch (error) {
    console.error("Error fetching IP geolocation:", error.message);
    res.status(500).json({ error: "Failed to process request" });
  }
});

/** Deletes the signed-in user (resolved from their own token with /scim2/Me). */
async function deleteUser(req) {
  const token = await getAccessToken();
  const me = await axios.get(`${IDP_BASE_URL_SCIM2}/Me`, {
    headers: { Authorization: `Bearer ${req.token}`, Accept: "application/scim+json" },
    httpsAgent: agent,
  });
  const scimId = me.data?.id;
  if (!scimId) {
    throw new Error("Could not resolve the SCIM user id");
  }
  return axios.delete(`${IDP_BASE_URL_SCIM2}/Users/${scimId}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "*/*" },
    httpsAgent: agent,
  });
}

/** Answers 403 for ForbiddenError, otherwise the given status and message. */
const sendError = (res, error, status, message) => {
  if (error instanceof ForbiddenError) {
    return res.status(403).json({ error: "Only the business's administrators can do this" });
  }
  return res.status(status).json({ error: message });
};

app.delete("/close-account", requireBearer, async (req, res) => {
  try {
    const response = await deleteUser(req);
    res.json({ message: "Account removed successfully", data: response.data });
  } catch (error) {
    logger.warn({ status: error.response?.status, message: error.message }, "DELETE /close-account failed");
    res.status(400).json({ error: "An error occurred while deleting user" });
  }
});

// Closing a business account removes the customer, not the business: IS also removes their
// copy inside the business.
app.delete("/close-business-account", requireBearer, async (req, res) => {
  try {
    await deleteUser(req);
    res.json({ message: "Business account removed successfully" });
  } catch (error) {
    logger.warn({ status: error.response?.status, message: error.message }, "DELETE /close-business-account failed");
    res.status(400).json({ error: "An error occurred while deleting business user" });
  }
});

app.post("/change-org-role", requireBearer, async (req, res) => {
  try {
    const { organizationId, userId, oldRoleName, newRoleName } = req.body;
    if (!organizationId || !userId || !newRoleName) {
      return res.status(400).json({ error: "organizationId, userId, and newRoleName are required" });
    }
    await assertBusinessAdmin(organizationId, req.token);
    await changeUserOrgRole(organizationId, userId, oldRoleName || null, newRoleName);
    res.json({ message: "Role updated successfully" });
  } catch (error) {
    sendError(res, error, 500, "Failed to change role");
  }
});

app.post("/assign-org-role", requireBearer, async (req, res) => {
  try {
    const { organizationId, userId, roleName } = req.body;
    if (!organizationId || !userId || !roleName) {
      return res.status(400).json({ error: "organizationId, userId, and roleName are required" });
    }
    await assertBusinessAdmin(organizationId, req.token);
    await assignUserToOrgRole(organizationId, userId, roleName);
    res.json({ message: "Role assigned successfully" });
  } catch (error) {
    sendError(res, error, 500, "Failed to assign role");
  }
});

app.get("/organization-id", requireBearer, async (req, res) => {
  try {
    const { businessName } = req.query;
    if (!businessName) {
      return res.status(400).json({ error: "businessName is required" });
    }
    const organizationId = await getOrganizationId(businessName);
    // A business the caller isn't in is "not found", so they learn nothing about it.
    const role = await getBusinessRole(organizationId, req.token);
    if (!role) {
      return res.status(404).json({ error: "Organization not found" });
    }
    res.json({ organizationId, role });
  } catch (error) {
    if (!(error instanceof ForbiddenError)) {
      logger.warn({ status: error.response?.status, message: error.message }, "GET /organization-id failed");
    }
    res.status(404).json({ error: "Organization not found" });
  }
});

app.get("/business", requireBearer, async (req, res) => {
  try {
    await assertBusinessAdmin(req.query.organizationId, req.token);
    const organization = await getOrganization(req.query.organizationId);
    const attribute = (organization.attributes || []).find((attr) => attr.key === "business-registration-number");
    res.json({ businessRegistrationNumber: attribute ? attribute.value : null });
  } catch (error) {
    logger.warn({ status: error.response?.status, message: error.message }, "GET /business failed");
    sendError(res, error, 400, "An error occurred while fetching business details");
  }
});

app.patch("/business-update", requireBearer, async (req, res) => {
  try {
    const { organizationId, businessRegistrationNumber, operation } = req.body;
    if (!organizationId || typeof businessRegistrationNumber !== "string" || !businessRegistrationNumber) {
      return res.status(400).json({ error: "Missing organizationId or business details in request" });
    }
    if (operation !== "ADD" && operation !== "REPLACE") {
      return res.status(400).json({ error: "operation must be ADD or REPLACE" });
    }
    await assertBusinessAdmin(organizationId, req.token);

    const token = await getAccessToken();
    const response = await axios.patch(
      `${IDP_BASE_URL}/api/server/v1/organizations/${organizationId}`,
      [{ operation, path: "/attributes/business-registration-number", value: businessRegistrationNumber }],
      {
        headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}` },
        httpsAgent: agent,
      }
    );
    res.json({ message: "Business details updated successfully", data: response.data });
  } catch (error) {
    logger.warn({ status: error.response?.status, detail: error.response?.data }, "PATCH /business-update failed");
    sendError(res, error, 400, "An error occurred while updating the business");
  }
});

app.post("/reprovision", requireBearer, async (req, res) => {
  try {
    // requireBearer resolved the user with the identity provider.
    const sub = req.user.sub;
    if (!sub) {
      return res.status(400).json({ error: "Could not resolve user identity" });
    }
    const adminToken = await getProvisioningToken();
    await axios.post(
      `${TRANSACTIONS_API_URL}/admin/provision`,
      { user_sub: sub, num_transactions: 60 },
      { headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" } }
    );
    logger.info({ sub }, "POST /reprovision: transactions provisioned");
    res.json({ status: "ok", user_sub: sub });
  } catch (error) {
    logger.error({ message: error.message }, "POST /reprovision: failed");
    res.status(500).json({ error: "Failed to reprovision transactions" });
  }
});

app.get("/transactions-summary", requireBearer, async (req, res) => {
  try {
    // requireBearer resolved the user with the identity provider.
    const sub = req.user.sub;
    if (!sub) {
      return res.json({ total: 0, recent: [], monthly_counts: {} });
    }
    // The dashboard asks for the latest 5; the transaction viewer for everything (bounded).
    const requested = Number.parseInt(String(req.query.limit ?? ""), 10);
    const limit = Number.isInteger(requested) ? Math.min(Math.max(requested, 1), 500) : 5;
    const adminToken = await getProvisioningToken();
    const response = await axios.get(`${TRANSACTIONS_API_URL}/admin/transactions`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      params: { user_sub: sub, limit },
      httpsAgent: agent,
    });
    res.json(response.data);
  } catch (error) {
    logger.warn({ error: error.message }, "GET /transactions-summary: failed");
    res.json({ total: 0, recent: [], monthly_counts: {} });
  }
});

/** Read at most the last `maxBytes` of a file, dropping the first (possibly cut) line. */
function readTail(filePath, maxBytes) {
  const { size } = fs.statSync(filePath);
  const start = Math.max(0, size - maxBytes);
  const buffer = Buffer.alloc(size - start);
  const fd = fs.openSync(filePath, "r");
  try {
    fs.readSync(fd, buffer, 0, buffer.length, start);
  } finally {
    fs.closeSync(fd);
  }
  const text = buffer.toString("utf-8");
  return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
}

// Internal demo-only tool — no auth, not linked from the app nav. Serves the token
// audit trail written by transactions-agent/app/audit_log.py and
// savings-goals-agent/audit_log.py, for the /tokenflow page.
app.get("/token-audit", (req, res) => {
  const { transaction_id } = req.query;

  let lines;
  try {
    lines = readTail(TOKEN_AUDIT_LOG_PATH, TOKEN_AUDIT_TAIL_BYTES).split("\n");
  } catch (error) {
    if (error.code === "ENOENT") {
      return res.json([]);
    }
    logger.error({ error: error.message }, "GET /token-audit: failed to read audit log");
    return res.status(500).json({ error: "Failed to read token audit log" });
  }

  let events = lines
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((event) => event !== null);

  if (transaction_id) {
    events = events.filter((event) => event.transaction_id === transaction_id);
  }

  events.sort((a, b) => a.epoch - b.epoch);

  res.json(events);
});

app.listen(PORT, () => {
  console.log(`🌐 Server running at: http://${HOST}:${PORT}`);
  // The agents' and apps' Moesif profiles, from the identity registry, so their own calls read
  // as e.g. "Transactions Agent".
  void syncAgents(path.join(__dirname, ".."), logger);
});
