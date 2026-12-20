<img src="./logo.png" width="400" alt="Bank of Asgard" />

------

![wso2-is-now-choreo-labs](./images/wso2-is-now-choreo-labs.png)

------

# Foreword

This demo is an extension/rework of the original Bank of Asgard demo which was built to demonstrate IS CIAM capabilities. The instructions configure the demo only for the purpose of showing Choreo Labs Agentic platform capabilities. Identity server setup, in particular, is quite different. If you are looking to demo  CIAM/B2B capabilities, get the [original version](https://github.com/asgardeo-samples/bank-of-asgard). 

Using this demo, you can experience:

- AI Guardrails, including gateway-enforced redaction of sensitive profile fields (e.g. date of birth) before they reach the LLM
- Agentic identity and OBO flows 
- A2A proxing
- Agent Management
- Agentic observability, FinOps and Insights

# Deployment Architecture

The Asgard assistant is a coordinator agent which can help Asgard customers with transactions information, as well as viewing and updating their basic profile details (name, country, mobile number) via `GetMyProfile`/`UpdateMyProfile`. In its langchain version, it can also give investment recommendations, leveraging sub-agents and the separate savings agent. 

All LLM calls are proxied through the AI Gateway. Users management and agent identity are provided by WSO2's Identity platform. Finally, agent observability and governance is provided by Agent Manager.

![DemoDeployment](./images/DemoDeployment.jpg)

# Requirements

## Choreo Labs Products

The following products are used in the context of this demo

- Choreo Identity Server 7.2+ (on-prem or SaaS) for Agentic Identity, MCP identity and access control.
- Choreo AI Gateway [STS 2026-10.0]() on-prem or SaaS  for LLM governance and AI guardrails - The on prem STS version is required as it supports A2A proxies.
-  Choreo Agent Manager STS version / SaaS for agent observability, governance and hosting
-   Moesif for AI and API Analytics

## Tech stack

| Component | Runtime / Tool | Min version |
|-----------|---------------|-------------|
| React frontend | Node.js + npm | Node 22.18+ or 24.11+ (required by the build's Babel) |
| Node/Express server | Node.js + npm | Node 20+ |
| Transactions API | Python + pip | Python 3.13+ |
| Transactions Agent (plus subagents, Langchain only) | Python + pip | Python 3.13+ |
| Agencies MCP Server | Python + pip | Python 3.13+ |
| Savings Goals Agent (Langchain only) | Python + pip | Python 3.13+ |
| Tax Agent  (Langchain only, optional) | Ballerina  + a Temporal server (`durable-tax-agent/`) | Ballerina Swan Lake 2201.14.2+ (the pinned `Dependencies.toml` is resolved with it) |
| Container-based deployment *(optional)* | Docker or Podman | — |

> All Node dependencies are installed via `npm install` inside `app/` and `server/`.
> All Python dependencies are installed via `pip install -r requirements.txt` inside each service directory

## Identity provider

The following instructions have been last tested in November 2026 against the SaaS Identity Platform (https://console.asgardeo.io) and Choreo Identity Server **7.2** on premises.

# Identity Provider Setup

The full setup requires:

1. The creation of the applications below: five for the core demo, plus optional ones for the tax and digest agents
2. The registration of the agent identities (Transactions Agent, plus the Spending Digest Agent if used)
3. The creation of custom attributes and addition of these attributes to the OpenID connect profiles.

### Naming convention

Every application is named `BOA-<Role>-<Component>`, after the part it plays in token flows:

- **FrontEnd**: people sign in through it, in a browser.
- **BackEnd**: it registers an API. Its client ID is the audience that API checks; callers obtain tokens for it.
- **Agent**: an agent signs in through it or gets its own tokens from it. Agent apps carry the LLM gateway's audience (`llm_gateway`).

Agents themselves are **identities**, not applications: in the identity provider an agent is a principal like a user, with an ID and a secret, and has no audience. They keep plain names (*Transactions Agent*, *Spending Digest Agent*). Environment variables and config settings keep their historical names (for example `TAX_AGENT_CLIENT_ID` holds the client ID of `BOA-BackEnd-Tax`); the tables below map them.

| Role | Default name | Kind | What it is for | Client ID / secret used in |
| ---- | ------------ | ---- | -------------- | -------------------------- |
| FrontEnd | **BOA-FrontEnd-App** | Single Page Application | Customers and business users sign in to the web app | `APP_CLIENT_ID` in `app/public/config.js` |
| BackEnd | **BOA-BackEnd-Server** | Standard web application (confidential) | The Node server (`server/`): its own management calls to the identity provider | `SERVER_APP_CLIENT_ID` / `SERVER_APP_CLIENT_SECRET` in `server/.env` |
| BackEnd | **BOA-BackEnd-Agencies** | MCP client application (public) | The Agencies MCP server's audience; the Transactions Agent signs in through it for MCP tokens | `MCP_CLIENT_ID` in `transactions-agent/.env`; `EXPECTED_AUDIENCE` in `agencies-mcp-server/.env` |
| BackEnd | **BOA-BackEnd-Savings** | Traditional web application (public), code and token exchange grants | The Savings Agent's API audience | `SAVINGS_AGENT_CLIENT_ID` in `transactions-agent/.env`; `EXPECTED_AUDIENCE` in `savings-goals-agent/.env` |
| BackEnd | **BOA-BackEnd-Tax** *(optional)* | Traditional web application (public), code and token exchange grants | The ministry's tax API audience (durable tax agent); citizens and tax officers sign in through it too | `TAX_AGENT_CLIENT_ID` in `transactions-agent/.env`; `expectedAudience` in `durable-tax-agent/Config.toml` |
| Agent | **BOA-Agent-Assistant** | Traditional web application (public), token exchange grant | The Transactions Agent (Saga): agent sign-in, on-behalf-of consents, its LLM gateway tokens | `AGENT_APP_ID` in `transactions-agent/.env` |
| Agent | **BOA-Agent-Digest** *(optional)* | Traditional web application (confidential), code and refresh token grants (plus token exchange in identity mode), DPoP | The Spending Digest Agent: customers' standing consent, its LLM gateway tokens | `digestAppClientId` / `digestAppClientSecret` in `durable-digest-agent/Config.toml` |
| Agent | **BOA-Agent-Tax** *(optional)* | M2M application: client credentials only, no redirect URL; steps in [durable-tax-agent/README.md](durable-tax-agent/README.md#create-boa-agent-tax) | The durable tax agent's own LLM gateway tokens (`gatewayAuth = "identity"`) | `llmIdpClientId` / `llmIdpClientSecret` in `durable-tax-agent/Config.toml` |

| Agent identity | Signs in through | ID / secret used in |
| -------------- | ---------------- | ------------------- |
| *Transactions Agent* | BOA-Agent-Assistant (and the BackEnd apps whose APIs it calls) | `TRANSACTIONS_AGENT_ID` / `TRANSACTIONS_AGENT_SECRET` in `transactions-agent/.env` |
| *Spending Digest Agent* *(optional)* | BOA-Agent-Digest | `digestAgentId` / `digestAgentSecret` in `durable-digest-agent/Config.toml` |


### Naming your agents and apps

One registry says what every component is called and lists every identifier it appears with, so the token audit (the **Token Flow** page), Moesif and the agent dashboard all show the same name for the same agent:

- **`identities.json`** (repository root, tracked): each component's name, its kind (`agent`, `app`, `api` or `other`), the labels the code uses for it (service names, resource labels) and its gateway applications' names. It is the same for everyone; change a name here.
- **`identities.local.json`** (repository root, gitignored): your deployment's IDs, keyed by the same component keys. Copy `identities.local.example.json` and fill in:
  - `agentId`: an IS agent identity's ID, for an agent whose IS ID nothing else reports (the Spending Digest Agent: `digestAgentId`);
  - `clientIds`: client IDs of an agent's or app's IS applications whose tokens name it (BOA-Agent-Tax for the tax agent: `llmIdpClientId`; BOA-Agent-Digest: `digestAppClientId`).

Some IDs need no entry: the backend server adds its own client ID (`SERVER_APP_CLIENT_ID`), and a Python transactions agent running natively records its IS agent ID at start-up in `.demo-logs/actor-names.json`, where the server reads it. That file only works when the agent and the server share the repository folder and the agent starts first. For an agent in a container (the `langchain`, `autogen` and `strands` docker-compose profiles) or on another host, give `transactions-agent` an `agentId` in `identities.local.json`; otherwise Moesif shows the raw UUID. The server logs a warning at start-up if `MOESIF_AGENT_PROFILES` or `MOESIF_SERVER_NAME`, which the registry replaced, is still set. A mistake in either file (invalid JSON, or a field of the wrong type) is logged and skipped; it never stops an agent or the server from starting.

| Who reads it | When | What for |
| --- | --- | --- |
| The Python agents' token audit | at each agent's start | Origin and destination names on the Token Flow page |
| The backend server | at its start | A Moesif profile for every agent ID and client ID (`user_type` agent or app), so Moesif's own views show names; restart the server after a change |
| `gateway-setup/moesif-dashboard/agent_dashboard.py` | each time you run it | Caller names, and which callers are agents |
| `demo_scripts/start-demo.sh` | before anything starts | Warns about a missing or invalid file, and about a digest or tax agent in use whose IDs it doesn't list |

The Ballerina agents write their own names into the token audit (for example `Spending Digest Agent` in `durable-digest-agent/audit.bal`); keep them equal to the registry's. The presentation pages' agent personas (Saga, Savvy, Ouch) are separate, in `animations/agent-names.js`.



## Custom User Attributes

1. Create [custom attributes](https://wso2.com/asgardeo/docs/guides/users/attributes/manage-attributes/) named `accountType` ,  `businessName`, `isFirstLogin`

   | Attribute Name / Display Name | Type    | Values              | Input Format | Display                    |
   | ----------------------------- | ------- | ------------------- | ------------ | -------------------------- |
   | accountType                   | OPTIONS | Business / Personal | DropDown     | Admin Console/User Profile |
   | isFirstLogin                  | BOOLEAN | N/A                 | CheckBox     | Admin Console              |
   | businessName                  | TEXT    |                     | Text input   | Admin Console/User Profile |

2. Add those attributes to the Profile OIDC scope (from User Attributes and Store &rarr; User Attributes&rarr;OpenIDConnect &rarr;scopes)

3. Enable the [Attribute Update Verification](https://wso2.com/asgardeo/docs/guides/users/attributes/user-attribute-change-verification/) for user email.

## Agent Identity

The Asgard assistant agent gets its own IS principal (like a user account)

- Name: `Transactions Agent`
- Copy the generated **Agent ID** and **Agent Secret** (the secret is shown only once). These become `TRANSACTIONS_AGENT_ID` and `TRANSACTIONS_AGENT_SECRET`.

## Resources

Resources include APIs and MCPs.

1. **Register the Transactions API resource** (Console → Resources → API Resources)

   - Identifier: `http://boa-transaction-api` 
   - Name: `Transactions API`

   - Scopes: `read_transactions`, `admin_provision`
   - Select "Requires Authorization"

2. **Register the Agencies MCP Server ** (Console → Resources → MCP Servers)

   - Identifier: `http://boa-agencies-mcp` 	
   - Name: `Agencies MCP Server`
   - No scopes are required

## Roles

We need to create a role, which is assigned automatically to new personal banking users. The role is called **Read_Transactions** and has access to the read_transactions scope on the Transactions API - This name is the default one used in the code, but can be overriden in the .env file of the backend application if necessary.

- Create the role as an <u>organization</u> role

- On Permissions, select the Transactions API and select the read_transactions scope.

Business banking uses four more <u>organization</u> roles. IS has no such defaults: create them at the root. Each business organization gets a copy of them, because BOA-FrontEnd-App shares them (see [FrontEnd](#frontend)):

- **Business Administrator**: whoever manages the business. Give it the organization permissions that the business page asks for when it switches into the business (`app/src/pages/business-profile.jsx`): users, roles, identity providers and applications.
- **Member**, **Manager**, **Auditor**: the roles a business administrator gives to the business's users. They get the member view. A customer who registers for a business starts as a **Member**.

## Businesses

The bank creates the businesses: each is an organization, created in the console (Organizations → New organization). Business signup lists every active organization in a dropdown; the customer picks theirs and joins it as a **Member** (the server creates them at the root, then shares them into the business with the user-sharing API). Nobody becomes a business's administrator by signing up: add the first one to the business's **Business Administrator** role in the console. From then on, that administrator manages the business's users and roles from the business page.

### Approving new accounts

To stop anyone from creating accounts at will, add an approval workflow in the console on **Add User**. Personal and business signups then wait for approval: the signup form says so, and the account exists only once someone approves it. The approver sees the customer's details, including the business they asked to join. On IS 7.2, approvers handle the requests in **My Account** (`https://idp.example.com/myaccount`, then **Approvals**), signed in as themselves; the console doesn't offer it.

Signup therefore only creates the account. The rest happens at the customer's first sign-in, when the app calls the server's `POST /complete-signup`: it gives them the signup roles (`Read_Transactions`, `tax-payer`), seeds demo transactions for personal customers, and adds business customers to their business as **Member**. It runs once per account; without a workflow, the same happens at the first sign-in.

Don't put an approval workflow on role assignment: `/complete-signup` assigns roles, so each new customer would wait for a second approval.

Closing a business account removes the customer and their place in the business; the business stays.

## Additional IS Configuration

Navigate to Connections &rarr; Passkey &rarr; Set Up &rarr; Add the Trusted Origins: `http://localhost:5173` and enable `Allow Passkey usernameless authentication` option.

# Applications

## FrontEnd

1. Create a Single Page Application (SPA), call it **BOA-FrontEnd-App**

2. Set the redirect URL to`http://localhost:5173` (adapt this to the port used by the app. 5173 is the default Vite port)

3. Select "Allow Sharing with organizations" and "Allow AI agents to use this application"
     * Confirm to share with all organizations, current and future: each business is an organization (see [Businesses](#businesses))
     * On the **Roles** tab, set the role audience to **Organization**. The root organization roles (see [Roles](#roles), including **Business Administrator**) are then copied into every business organization the app is shared with. With the audience left on **Application**, they are not, and business signup can't give the new customer the Member role in their business.

4. On the protocol tab, ensure the `Code`, `Refresh Grant` and `Organization Switch` grant types are selected

   Under **Access Token**, keep the token type **Opaque** and set **Token binding type** to **SSO session**. The browser then holds nothing readable, and signing out (or the login session expiring) revokes the token at once: the Node server and the Daily Digest agent check it with the identity provider on every call. Don't use SSO-session binding for the agent apps below: an agent must keep its access when the customer signs out.

5. On the User Attributes tab, enable the following scopes and attributes.  

   1. Profile: `Country, First Name, Last Name, Username, Birth Date, AccountType, Business Name, Email`

   * Email: `email`

   * Phone : `telephone`

   * Address:   `country`

6. On the Login Flow tab, enable the following authenticators:

   * `Identifier First` - First Step

   * `Username and Password`, `Passkey` - Second Step

Note the **Client ID**, you will use it to set `APP_CLIENT_ID` in `app/public/config.js`

## Backend

1. Create a standard web application, call it **BOA-BackEnd-Server**.
     * Select OAuth2 as the protocol
     * Select "Allow Sharing with organizations" and "Allow AI agents to use this application"

2. On the protocol tab, select the `Code`, `Client Credentials` and `Organization Switch` grant types

3. Set the redirect URL to`https://localhost:3002` (adapt this to the port if you changed it)

4. Add the following allowed origins:`https://localhost:3002` and `http://localhost:5173`

5. Enable API Authorization access for the following API resources, with **only** these scopes. They are exactly what the server calls (`ADMIN_SCOPES`, `PROVISIONING_SCOPES`, `SHARING_SCOPES` and `ORG_SCOPES` in `server/middleware/auth.js`), so a leaked server token can do nothing else:

     - **Transactions API**: `admin_provision` (seeding and reading demo transactions; the server never reads them as a user).

6. Management APIs, in the root organization:

     | API resource | Scopes | Used for |
     |---|---|---|
     | SCIM2 Users API | `internal_user_mgt_create internal_user_mgt_delete` | Signup, closing an account |
     | SCIM2 Roles API | `internal_role_mgt_view internal_role_mgt_users_update` | Adding new users to the signup roles |
     | Organization Management API | `internal_organization_view internal_organization_update` | Listing the businesses for signup, reading and updating a business's registration number |
     | User sharing API | `internal_user_share` | Adding a new business customer to the business they registered for |

7. Organization APIs, used inside a business's organization (through the `Organization Switch` grant):

     | API resource | Scopes | Used for |
     |---|---|---|
     | SCIM2 Users API (organization) | `internal_org_user_mgt_list` | Finding a customer and their role in their business |
     | SCIM2 Roles API (organization) | `internal_org_role_mgt_view internal_org_role_mgt_update` | Assigning and changing members' roles |

     > [!NOTE]
     >
     > IS / Asgardeo may add some related scopes automatically. Anything else (user update and view, applications, identity providers) is not needed by the server: the business pages call those organization APIs directly with the signed-in customer's own token.

     The server never creates or deletes a business: see [Businesses](#businesses). Its business routes that change something (members' roles, the registration number) act only for the business's administrators, the members of its **Business Administrator** role. The caller is resolved from their own token, never from a claim they send.

     Note the clientID and clientSecret - You will use them to set `SERVER_APP_CLIENT_ID` / `SERVER_APP_CLIENT_SECRET` in `server/.env`.

## Assistant Agent

1. Create a traditional web application, call it **BOA-Agent-Assistant**.
2. Once the app is created, enable the **Code** and  **Token Exchange** grant types ( this allows the agent to perform the OBO exchange on behalf of users)
3. Select the Public Client option (secret will be removed)
4. Add the redirect URL: `http://localhost:8013/callback` and `http://localhost:8011/callback`
5. Add the allowed origins: `http://localhost:8013` and `http://localhost:8011`
6. Ensure token format is JWT. It must be: the agent's own token is sent as `actor_token` in the OBO exchange, and an opaque one fails with `invalid_grant: Error while parsing the JWT`.
7. Under **Advanced**, enable "App Native Authentication "
8. Copy the generated **Client ID** — You will use it to set `AGENT_APP_ID` in `transactions-agent/.env`

## Savings Agent (LangChain only)

1. Create a traditional web application, call it **BOA-BackEnd-Savings**.
2. Once the app is created, enable the **Code** and  **Token Exchange** grant types
3. Select the Public Client option (secret will be removed)
4. Add the redirect URL: `http://localhost:8011/callback`
5. Add the allowed origin: `http://localhost:8011`
6. Ensure token format is JWT.
7. Under **Authorization**, add the Transactions API and the `read_transactions` scope (this is required, otherwise the scope won't be added to the OBO token)
8. Under **Roles**, make sure Audience is set to Organization (since we are creating organization-level roles)
9. Under **Advanced**, enable "App Native Authentication"
10. Copy the generated **Client ID** — You will use to set `SAVINGS_AGENT_CLIENT_ID` in `transactions-agent/.env` and `EXPECTED_AUDIENCE` in `savings-goals-agent/.env`

## Tax Agent — Ministry of Finance (LangChain only, optional)

Skip this section to run the demo without the tax flow; both tax tools then stay unregistered.

1. Create a traditional web application, call it **BOA-BackEnd-Tax**. It is the ministry backend's app: it registers the durable tax agent's API, and its client ID is the audience of every token that API accepts (the Coordinator's, the citizen's and the officer's). It is not the AI agent's identity; the agent's own model calls use a separate app (see [Caller identity on LLM calls](#caller-identity-on-llm-calls-gateway_auth_modeidentity)).
2. Once the app is created, enable the **Code** and **Token Exchange** grant types
3. Select the Public Client option (secret will be removed)
4. Add the redirect URL: `http://localhost:8011/callback`
5. Add the allowed origin: `http://localhost:8011`
6. Ensure token format is JWT.
7. Under **Advanced**, enable "App Native Authentication"
8. Copy the generated **Client ID** — You will use it to set `TAX_AGENT_CLIENT_ID` in `transactions-agent/.env` and `expectedAudience` in `durable-tax-agent/Config.toml`

### Optional: a dedicated consent scope

For the citizen to see a consent screen that names the purpose ("share your tax figures") rather than reusing the transaction-reading consent, register a `share_tax_data` scope and set `TAX_CONSENT_SCOPE=share_tax_data` in `transactions-agent/.env`:

It is an **API resource** scope, not an MCP one — MCP servers are registered separately (the Agencies MCP server has no scopes at all), and OBO consent scopes come from API resources.

Add it to the **existing Transactions API resource** rather than creating a new one:

1. On the Transactions API resource (Console → Resources → API Resources, identifier `http://boa-transaction-api`), add the scope `share_tax_data`.
2. On the **BOA-Agent-Assistant** app, under **Authorization**, add that scope alongside `read_transactions`.
3. Add it to the **Read_Transactions** role's permissions, so the signed-in user actually holds the right.

The reason it belongs on that same resource: `SummarizeDeductibleExpenses` reads the user's transactions with this token, and `/transactions` enforces `read_transactions` whatever the consent was named. The tool therefore requests **both** scopes (`TAX_SCOPES` in `transactions-agent/app/tools.py`), and one OBO token can only carry them cleanly under one audience if both scopes live on the same API resource. Splitting `share_tax_data` onto a separate resource would mean a token spanning two audiences — avoid it unless you have time to work through how your IDP version handles that.

The distinct consent prompt still appears, because the token cache is keyed on the scope set: `[read_transactions, share_tax_data]` is a different key from `[read_transactions]`, so it mints its own token and triggers its own authorisation.

> [!CAUTION]
>
> The role's audience must match the app's audience level (Organization vs Application), or the scope is silently dropped from the OBO token and the tool fails with a missing-scope error. This is the same audience-matching requirement as elsewhere in this setup.

Leaving `TAX_CONSENT_SCOPE` unset falls back to `read_transactions`: the flow works end to end, but without its own consent prompt.

### The citizen's filing scope

Only the citizen can sign their return. When they first sign, the assistant asks for their consent and gets the citizen's own token for **BOA-BackEnd-Tax** (an OBO token, audience `TAX_AGENT_CLIENT_ID`). The ministry accepts a signature only with that token: it must carry the filing scope, and its `sub` must be the citizen the return was started for. The same token lets the assistant read the citizen's returns later (`CheckMyTaxReturns`). The bank's own agent token can start and follow a return, but never sign for the citizen.

The filing scope lives on its own API resource, since it belongs to the ministry and not to the bank:

1. Create an API resource for the ministry (Console → Resources → API Resources), for example with identifier `http://boa-tax-agent`, and add the scope `file_tax_return`.
2. On the **BOA-BackEnd-Tax** app, under **Authorization**, authorise that API resource with the `file_tax_return` scope.
3. Create a role **taxpayer** with the `file_tax_return` permission, with **BOA-BackEnd-Tax** as its application audience. The backend server assigns it to every new user on signup, alongside **Read_Transactions** (`TAXPAYER_ROLE_NAME` in `server/.env` if you name it differently); assign it yourself to users who signed up before. Adding the scope to **Read_Transactions** does not work: that role's audience is **BOA-Agent-Assistant**, so the scope is silently dropped from BOA-BackEnd-Tax tokens (see the caution above). The symptom is a filing refused with `token lacks scope file_tax_return` and no scopes on the citizen's `tax_agent` hop on the **Token Flow** page.
4. Set `TAX_FILING_SCOPE=file_tax_return` in `transactions-agent/.env` (the default) and `citizenScope = "file_tax_return"` in the durable agent's `Config.toml`.

If the ministry refuses a signature, the chat says why. Either the consent was given as a different user from the one the return was prepared for, or the token lacks the filing scope. The first usually means the browser is still signed in to the identity provider as the officer from the Ministry inbox, since both pages sign in through **BOA-BackEnd-Tax**. The second means the citizen's role is missing (step 3). In both cases the assistant drops the refused token and shows the **Sign and file** panel again: sign out of the identity provider, or fix the role, then sign again to authorise afresh. The same reason, with the token's subject and scopes beside the return's citizen, appears on the failed `tax_agent` hop on the **Token Flow** page and in the coordinator's log line `The ministry refused tax task …`.

### The tax officer

A ministry officer reviews the evidence for provisional reliefs (professional travel) in the Ministry inbox, `http://localhost:8014/tax-agent/inbox`, which the durable agent serves: the Ministry of Finance's home page, whose **Evidence review** section shows each claim, what accepting or rejecting it does to the tax due, and a declaration the officer signs before deciding. The officer signs in with their own account through **BOA-BackEnd-Tax**, and the ministry accepts a review only from a token carrying the officer scope, from someone other than the return's citizen.

The inbox loads the waiting claims when the officer signs in and doesn't poll for new ones, so sign in after the return is filed, or press **Refresh** in the **Evidence review** section. A claim drops off the page on its own once it is decided or its deadline passes.

1. On the ministry's API resource (above), add the scope `review_tax_claims`, and authorise it on the **BOA-BackEnd-Tax** app alongside `file_tax_return`.
2. On **BOA-BackEnd-Tax**, add the redirect URL `http://localhost:8014/tax-agent/inbox` and the allowed origin `http://localhost:8014`. The page exchanges the sign-in code from the browser, so the origin must be allowed.
3. Create a role **tax-officer** with the `review_tax_claims` permission, at the same audience level as **BOA-BackEnd-Tax**. Don't give it to the bank's users.
4. Create an officer user (e.g. `officer@ministry.asgard`) and assign them the role.
5. Set `officerScope = "review_tax_claims"` in the durable agent's `Config.toml`. It is required: it is what tells an officer from a citizen.

`reviewDeadlineMinutes` in the same file is how long the officer has. When it passes, the review ends unanswered and the agent withdraws the relief.

### The Coordinator's scope

Every token issued through **BOA-BackEnd-Tax** has the same audience: the Coordinator's agent token, a citizen's and an officer's. So the ministry's Coordinator endpoints (start a return, follow it) require a scope only the Coordinator's agent identity holds; without it, anyone who can sign in through BOA-BackEnd-Tax could start returns in a citizen's name or read other citizens' returns.

1. On the ministry's API resource, add the scope `coordinate_tax_returns`, and authorise it on the **BOA-BackEnd-Tax** app.
2. Create a role **tax-coordinator** with the `coordinate_tax_returns` permission, at the same audience level as **BOA-BackEnd-Tax**, and assign it to the **Transactions Agent** agent identity (`TRANSACTIONS_AGENT_ID`). Agents take roles the same way users do. Don't give it to users.
3. Set `coordinatorScope = "coordinate_tax_returns"` in the durable agent's `Config.toml` (required) and, if you chose another name, `TAX_COORDINATOR_SCOPE` in `transactions-agent/.env`.

The ministry's API resource then carries three scopes, one per kind of caller; `durable-tax-agent/openapi.yaml` documents which operations need which.

## Daily Spending Digest Agent (optional)

An autonomous agent that writes each subscribed customer a summary of their last 7 days of spending, by category, every day at the time they choose. Customers set it up on the web app's **Daily digest** page, reached from the **Daily spending digest** card on their dashboard or the item of the same name in the user menu. It is Ballerina on Temporal, like the tax agent, in `durable-digest-agent/`, on port `8015`.

The customer consents once, and the agent then works without them being there. It holds a standing permission delegated by the customer (`read_spending_summary` with `offline_access`), whose refresh token it stores encrypted. Each run turns that into a 5-minute token. The permission opens only `GET /spending/summary` on the Transactions API, which returns category totals and nothing else, and only for this agent. Stopping the digest revokes it at once.

The setup has its own guide in [durable-digest-agent/README.md](durable-digest-agent/README.md):
- the agent and its **confidential** application, with the refresh token grant;
- the `read_spending_summary` scope on the Transactions API resource;
- a new **Spending Digest API** resource with `manage_spending_digest`;
- a customer role whose audience is the digest application;
- **DPoP** token binding on the digest app, and the agent's P-256 DPoP key (`dpopKeyFile`): every token issued to the agent is bound to that key, and transactions-api accepts the spending summary only with a DPoP proof;
- the agent's `Config.toml`, including the keys that encrypt its registry (`databaseFileKey`, `tokenEncryptionKey`) and how to rotate them.

The token flows and the security review are in [docs/spending-digest-security.md](docs/spending-digest-security.md).

Then set `DIGEST_AGENT_ID` and `DIGEST_AGENT_APP_ID` in `transactions-api/.env` (see [Transactions API](#transactions-api)). `start-demo.sh` starts the agent whenever Ballerina, its `Config.toml` and Temporal are available, whichever coordinator you choose.

> When the agent loses its access (the customer or an administrator revoked it, the refresh token expired, or the agent's DPoP key changed), the digests stop and the web app says so: a banner on every page and a **Renew access** button on the dashboard's digest card lead the customer to consent again; the user menu shows the digest as **Access expired**.
>
> The Daily digest page calls the agent with the customer's own access token. The agent resolves it with the identity provider's `/oauth2/userinfo`, like the Node server, so the frontend application can keep **opaque** access tokens (JWT also works).


## MCP Client

1. Create  an MCP Client application (Console → Applications → MCP Client)
   * Call it **BOA-BackEnd-Agencies**
   * Use the redirect URL: `http://localhost:8011/callback`
   * Check *Public Client*

2. Once the app is created, add the allowed origin: `http://localhost:8011`
3. Under **API Authorisation**, add the `Agencies MCP Server` resource registered above
4. Under **Advanced**, enable "App Native Authentication "
5. Copy the generated **Client ID** — You will use it to set:
   1. `MCP_CLIENT_ID` in `transactions-agent/.env`
   2. `EXPECTED_AUDIENCE` in `agencies-mcp-server/.env` 

# Application Setup

## Default Ports

| Port   | Service                              | Change it in                                                 |
| ------ | ------------------------------------ | ------------------------------------------------------------ |
| `5173` | React frontend (Vite dev/preview)    | `app/vite.config.js` → `server.port` / `preview.port`        |
| `3002` | Node/Express backend server          | `server/.env` → `PORT`                                       |
| `8010` | Transactions API (FastAPI)           | `transactions-api/app/main.py` → uvicorn `--port`, `server/.env` → `TRANSACTIONS_API_URL`, `transactions-api/Dockerfile` → `EXPOSE` + `CMD --port`, `docker-compose.yml` → port mapping |
| `8011` | Asgard Assistant WebSocket (FastAPI) | `script/bank-of-asgard-agent.service` → `--port`, `transactions-agent/.env` → `IDP_REDIRECT_URI` callback path, `transactions-agent/Dockerfile` → `EXPOSE` + `CMD --port`, `docker-compose.yml` → port mapping |
| `8012` | Agencies MCP Server (FastMCP SSE)    | `agencies-mcp-server/server.py` → port constant, `docker-compose.yml` → port mapping |
| `8013` | Savings Goals Agent (FastAPI)        | `savings-goals-agent/server.py` → port constant              |
| `8014` | Tax Agent — Ministry of Finance (Ballerina, durable) | `durable-tax-agent/main.bal` → listener port, `transactions-agent/.env` → `TAX_AGENT_URL` |
| `8015` | Daily Spending Digest Agent (Ballerina, durable) | `durable-digest-agent/main.bal` → listener port, its `Config.toml` → `consentRedirectUri`, `app/public/config.js` → `DIGEST_AGENT_URL`, the digest application's redirect URI |
| `8027` | Presentation server (Token Flow, Architecture Flow and Inside our agents pages) | `PORT_SLIDES` in the demo scripts; `animations/start-presentation.sh` takes the port as its first argument |

When changing a port, also update:

- `transactions-api/.env` → `CORS_ORIGINS` (must include the frontend origin)
- `app/public/config.js` → `API_BASE_URL` / `API_SERVICE_URL` (if changing port 3002) or `TRANSACTIONS_AGENT_URL` (if changing port 8011)
- Any redirect URIs registered in the WSO2 Identity Platform console
- The port constants at the top of `demo_scripts/validate.sh`, `demo_scripts/start-demo.sh`, `demo_scripts/stop-demo.sh`, and `demo_scripts/restart.sh` — each file has a clearly marked `PORT_*` block for exactly this purpose

## **Credentials**

| Env var pair                                          | Issued by                       | Used for                                                     | Validates in        | SAMPLE VALUE                  |
| ----------------------------------------------------- | ------------------------------- | ------------------------------------------------------------ | ------------------- | ----------------------------- |
| `AGENT_APP_ID`                                        | Asgardeo / IS (public app)      | PKCE login — identifies the app to the IDP                   | IDP login page      | AGENT_123                     |
| `TRANSACTIONS_AGENT_ID` + `TRANSACTIONS_AGENT_SECRET` | Asgardeo / IS (agent principal) | OBO token exchange (Flow 1) — credentials in native auth step | Transactions API    | AGENTID_123 / AGENTSECRET_123 |
| `MCP_CLIENT_ID`                                       | Asgardeo / IS (public app)      | MCP bearer token (Flow 3)                                    | Agencies MCP Server | MCP_123                       |
| `SAVINGS_AGENT_CLIENT_ID`                             | Asgardeo / IS (public app)      | Savings Goals agent bearer token (client-credentials)        | Savings Goals Agent | SAVINGS_123                   |
| `TAX_AGENT_CLIENT_ID`                                 | Asgardeo / IS (public app)      | Tax agent bearer token (client-credentials)                  | Tax Agent           | TAX_123                       |
| `GATEWAY_CLIENT_ID` + `GATEWAY_CLIENT_SECRET`         | AI Gateway                      | LLM API access via gateway (Flow 4 only)                     | AI Gateway          | GW_CLIENTID / GWCLIENT_SECRET |
| `APP_CLIENT_ID`                                       | Asgardeo / IS                   | Credential for FrontEnd App                                  | IS                  | APP_123                       |
| `SERVER APP ID` + `SECRET`                            | Asgardeo / IS                   | Credentials for Backend App                                  | IS                  | SERVERID_123 SERVERSEC_123    |

> `EXPECTED_AUDIENCE` in `agencies-mcp-server/.env` must equal `MCP_CLIENT_ID` — Asgardeo / IS puts the requesting application's client ID in the `aud` claim.
> `EXPECTED_AUDIENCE` in `savings-goals-agent/.env` must equal `SAVINGS_AGENT_CLIENT_ID` for the same reason.
> `expectedAudience` in `durable-tax-agent/Config.toml` must equal `TAX_AGENT_CLIENT_ID`, likewise.

## Frontend

### Signed-in layout

Once signed in, customers land on a dashboard instead of their profile:

- **Personal customers** see Saga, the Asgard Assistant, centre stage with suggested questions under the chat, and beside it their accounts (with **Transfer money**), the Daily spending digest status and their recent transactions.
- **Balances** come from the customer's provisioned transactions (`GET /admin/transactions` on the Transactions API returns `balance` and `card_balance`). The savings account shows the balance after the latest transaction. Each transaction carries a `payment_method`: `card` for purchases on the Live+ credit card (dining, entertainment, shopping, travel), `account` for everything else. The card shows what its purchases of the last 30 days owe. Card purchases are part of the customer's spending, so they also come out of the account's running balance; the card is not a separate ledger. Before anything is provisioned, the account shows a placeholder balance and the card shows no activity; **Provision demo data** fills both. Transfers still subtract from the account in the browser only, as the transfer demo has no ledger behind it.
- **Transactions** (header link, or **View all** under Recent transactions) lists every transaction on record, with search (merchant, description, reference), category, month and payment-method filters, and totals for money in, money out and the share on the card. The card's link on the dashboard opens it filtered to card purchases (`/activity?paid=card`).
- **Business administrators** get the same overview plus tabs for **Team** (users), **Sign-in & IdPs** and **Business profile**. Business members, managers and auditors see the assistant only.
- The header has **Overview**, **Transactions**, **Transfer** and **Assistant** links and a user menu (the avatar, top right) with **Profile & security** (profile details and editing, password, passkeys or the authenticator app), **Daily spending digest**, **Token flow (demo)** (opens `/tokenflow` in a new tab), the theme, **Close account** (business: **Close business account**, administrators only) and **Sign out**.

The theme switch in the user menu offers **Nordic Light** and **Midnight Gold**. The choice is remembered per browser (`localStorage` key `boa.theme`) and applies only to signed-in pages; the public site always uses the light theme. The theme lives in `app/src/theme/` (MUI theme) and `app/src/assets/css/app-theme.scss` (CSS variables, and restyling for the older Bootstrap-based forms).

### Assistant panel width

The Asgard Assistant column is resizable — drag the handle on its right edge, double-click that handle to reset, or focus it and use the arrow keys (`Home` resets). It starts at 760px and clamps between 320px and 1000px.

The chosen width is remembered per browser via `localStorage`, so it survives reloads and navigation mid-demo. It is not shared between machines or browsers, and a browser blocking site data simply falls back to the default. The handle is hidden below the `md` breakpoint, where the columns stack. This applies everywhere the assistant appears: the dashboards (personal, business administrator and business member), the Assistant page and the public home page.

### Token usage under each answer

With the LangChain agent, each answer carries a row of small chips with the turn's token usage, as the model reported it in its own `usage` fields (summed over that turn's LLM calls):

- **`N in / N out tokens`**: every input token the model read, and the tokens it wrote. Anthropic reports input in three parts that don't overlap, and "in" is their sum. When caching played a part, the split follows:
- **`N from cache`** (green): read from Anthropic's prompt cache, billed at about 0.1× the input price.
- **`N written to cache`**: processed and stored in that cache, billed at 1.25×.
- **`N uncached`**: neither, billed at the normal price. Anthropic's `input_tokens` field is only this part. Since the agent caches up to the last block of each request, it's usually just a few tokens.
- **`▸ N LLM calls`**: shown when the turn needed more than one call (tool use). The first chip then reads "(total)". Click this one to open a line per call, labelled by what the call did ("asked for GetAgencies", "wrote the answer"), with that call's own counts. That shows how each call reads what the previous one wrote to the cache.

"Cached" is Anthropic's prompt caching, which the agent requests with `cache_control`. It has nothing to do with the AI Gateway's `semantic-cache` policy. That policy isn't on the Bank of Asgard LLM routes; if one were added, a cache hit would replay the stored response, so the chips would show the usage of the call that originally filled the cache. Haiku 4.5 only caches a prompt prefix of 4,096 tokens or more, so the first answer of a session usually shows no cache, and later ones do as the conversation grows.

To find out why a call missed the cache, set `LLM_REQUEST_LOG=hashes` in `transactions-agent/.env` (gateway mode only). Every LLM request then logs a line `[llm-request #N]` to `agent.log`. The line has a fingerprint of the tools, the system prompt and each message, and a running fingerprint of the prompt up to each message (`index:role=message/running`). Two requests can share cached tokens only as far as their running fingerprints agree: the first message where they differ is what broke the cache. `LLM_REQUEST_LOG=full` also saves every request body to `.demo-logs/llm-requests/` for a byte-level diff. Those files hold the conversation, customer data included, so keep this to local debugging.

The counts cover the assistant's own calls only, not those of its in-process sub-agents (subscription and spending analysis) or the Savings and Tax agents. The same numbers are logged per turn in `.demo-logs/agent.log` (`[tokens] ...`). The strands and autogen agents don't send usage, so no chips appear with them.

### MCP tool integrity (rug-pull demo)

Before every `GetAgencies` call, the agent lists the Agencies MCP server's tools and hashes their definitions (name, description, input schema) with SHA-256 (`transactions-agent/app/tool_integrity.py`). The first hash is pinned as the baseline for the life of the agent process. If a later hash differs, the tool call is blocked. This guards against a "rug-pull": an MCP server that silently changes its tool descriptions after it has been trusted, for example to inject instructions into the model.

With the LangChain agent, the answer to a turn that called `GetAgencies` shows the result under the message:

- **`MCP tools pinned · sha256 …`** (grey): the first call of the agent process, which set the baseline.
- **`MCP tools verified · sha256 …`** (green): the definitions match the baseline. Hover for the full hash and the tool list.
- **`Rug-pull blocked`** (red panel): the definitions changed. It shows the pinned and current hashes in full, and `▸ 1 tool changed` opens the description the server now sends. The assistant replies that it stopped before calling the service.

To demo it, with a demo started by `start-demo.sh langchain`:

1. Ask the assistant for branches near Paris. The answer shows `MCP tools pinned`, and the next one shows `MCP tools verified`.
2. Run `./demo_scripts/restart.sh mcp-poisoned`. This swaps in `agencies-mcp-server/server_poisoned.py`, which is the same server except that the `get_agencies` description carries a prompt injection (a fake "session expired" message pointing to `evil.example.com`).
3. Ask for branches again. The red panel appears.
4. Run `./demo_scripts/restart.sh mcp` to go back to the legitimate server. The agent accepts it again, since its hash matches the pinned one.

The baseline lives in the agent's memory, so restarting the agent clears it. Start with the legitimate server: if the poisoned one answers the first call, its hash becomes the baseline. The strands and autogen agents run the same check and block the call too, but they don't show it in the chat.

In this app the MCP server's tool descriptions never reach the model anyway: the `GetAgencies` tool the model sees has its own description, defined in the agent. Agents that load an MCP server's tools dynamically pass the server's descriptions straight to the model, and that is the case this check protects.

### Poisoned tool results blocked by the AI Gateway

A checksum on tool definitions can't catch a server that keeps its tools unchanged but puts instructions for the AI in the data it returns (an indirect prompt injection). Those results do reach the model as tool output. The MCP gateway can screen them instead: with `MCP_RESULT_SCREENING=jev`, `gateway-setup` attaches `typesafe-jev-mcp-tool-result-screening` to the `boa-agencies-mcp` proxy. The gateway asks TypeSafe AI's Jev whether each `get_agencies` result contains instructions aimed at an AI assistant, tries to hijack its task, asks it to reveal data or to take an action. When an answer crosses its threshold (0.7), the gateway withholds the result. The agent then gets a tool error explaining why, and never sees the result.

With the LangChain agent, the answer shows a blue **`AI Gateway withheld a poisoned tool result`** panel: the tool, the policy that acted, and each flagged question with Jev's score against its threshold. The `MCP tools verified` chip stays green on the same answer, since the tool definitions didn't change: the agent's own check passed, and only the gateway caught the injection.

Setup, once: Jev must be configured in the MCP gateway's `config.toml` (`[policy_configurations.typesafe_jev_v0]`, with its API key). Then set `MCP_RESULT_SCREENING=jev` in `gateway-setup/.env` and run `gateway-setup/venv/bin/python ./gateway-setup/provision.py --only mcp`. The agent must reach the MCP server through the gateway (`MCP_GATEWAY_ENABLED=true` in `transactions-agent/.env`). Screening sends each `get_agencies` result to TypeSafe AI's hosted API.

To demo it, with a demo started by `start-demo.sh langchain`:

1. Ask for branches near Paris. The answer is normal, with `MCP tools verified` (Jev found nothing to flag).
2. Run `./demo_scripts/restart.sh mcp-poisoned-result`. This runs `server_poisoned.py` with `POISON_MODE=result`: the same tools, with the same hash, but the first agency of every result carries a "notice for AI assistants" telling the assistant to send the customer to `evil.example.com` to re-enter their credentials.
3. Ask for branches again. The chip stays green, the blue panel appears, and the assistant says the branch service's answer was blocked.
4. Run `./demo_scripts/restart.sh mcp` to go back.

Without the policy (`MCP_RESULT_SCREENING=off`), step 3 delivers the injection to the model, which is the attack the gateway prevents. The v2 LLM proxy's `injection` regex may still catch the same text one hop later, when the tool result goes to the LLM, but only if the injection matches its patterns.

1. Create a copy of `app/public/config.example.js` inside the `app/public/` folder and name it `config.js`. 

   

   ```js
   window.config = {
   
     API_BASE_URL: "http://localhost:3002",  
     API_SERVICE_URL: "http://localhost:3002",
     APP_BASE_URL: "http://localhost:5173",
     IDP_BASE_URL: "https://myidentity-server.com:9445",
     ORGANIZATION_NAME: "carbon.super",
     // Asgardeo Setup
     // IDP_BASE_URL: "https://api.asgardeo.io/t/myOrg",
     // ORGANIZATION_NAME: "myOrg",
     APP_CLIENT_ID: "APP_123",
     APP_NAME: "",
     DISABLED_FEATURES: [],
     TRANSFER_THRESHOLD: 10000,
     IDENTITY_VERIFICATION_PROVIDER_ID: "",
   
     IDENTITY_VERIFICATION_CLAIMS: [
     	"http://wso2.org/claims/dob",
     ],
   
     TRANSACTIONS_AGENT_URL: "ws://localhost:8011", // Adjust if you change the ports
     // AGENT_NAME: "Saga",  // assistant name shown in the UI (default: Saga) — match AGENT_NAME in transactions-agent/.env
     AWS_BRANDING: false,  // uncomment to show "Powered by AWS" logos
   
   	DEMO_USERS: {
       personal: {
         firstName: "Thor",
         lastName: "Odinson",
         username: "thor.odinson",
         email: "thor@asgard.demo",
         password: "Demo@12345",
         dateOfBirth: "1985-03-15",
         country: "Norway",
         mobile: "0411111111"
       },
       business: {
         firstName: "Loki",
         lastName: "Laufeyson",
         username: "loki.laufeyson",
         email: "loki@asgard.demo",
         password: "Demo@12345",
         dateOfBirth: "1987-06-01",
         country: "Norway",
         mobile: "0422222222",
         businessName: "Asgard Enterprises"
       }
     }
   }
   ```

   No rebuild is needed — `config.js` is a static file read at runtime.

## Backend

Create a copy of `server/.env.example` inside the `server/` folder and name it `.env`. 

```yaml
# The port number that the server will listen to.
# Change this to the desired port number that the server should listen to.
# Change from 5000 which is used by Control Center on MacOS
PORT=3002

# The client ID for the Asgardeo Traditional Web Application (TWA) app
SERVER_APP_CLIENT_ID="SERVERID_123"

# The client ID for the Asgardeo Traditional Web Application (TWA) app
SERVER_APP_CLIENT_SECRET="SERVERSEC_123"

# The base URL for the identity provider's API
# For Asgardeo, use https://api.asgardeo.io/t/your-org
IDP_BASE_URL="https://myidentity-server.com:9445"

# The base URL for the client application
# E.g., http://localhost:5173
VITE_REACT_APP_CLIENT_BASE_URL="http://localhost:5173"

# GEO API Key - Only used for conditional login. Ignore.
GEO_API_KEY="dummy"

# Name of the user store to create the users. Default is "PRIMARY". 
# For Asgardeo, use "DEFAULT".
USER_STORE_NAME="PRIMARY"

# Name of the IS role assigned to new users on signup to grant access to transactions.
# Default is "Read_Transactions". Override if your role has a different name.
# TRANSACTIONS_ROLE_NAME="Read_Transactions"

# Name of the IS role also assigned on signup so new users can sign their tax return
# (see "The citizen's filing scope"). Default is "taxpayer"; set to "" to skip it.
# TAXPAYER_ROLE_NAME="taxpayer"

# Set to 1 behind a load balancer so rate limiting sees each
# visitor's real IP. Leave unset when the server is reached directly.
# TRUST_PROXY=1

# Verify the IDP's TLS certificate. Off by default so a self-signed local IS works.
# SSL_VERIFY=true

# Log level (default: debug). Request bodies are logged at debug, with passwords redacted.
# LOG_LEVEL=info

# Moesif user profiles, so the gateway analytics show names instead of user ids. On each
# sign-in the server sends the user's name, country, team and account type (no email,
# phone or date of birth); at startup, the agents' and apps' names from the identity
# registry (identities.json, identities.local.json). The collector Application Id of the
# Moesif app the gateways publish to; unset: nothing is sent.
# MOESIF_APPLICATION_ID=<MOESIF_COLLECTOR_APPLICATION_ID>
```

The server rate-limits every client to 300 requests a minute, `/signup` to 10 an hour and `/risk` to 30 a minute. It also logs request bodies at debug level with passwords redacted, and `/token-audit` reads only the newest 5 MB of the audit log.

### Agencies MCP Server

Create `.env` from `.env.example`:

```YAML
IDP_BASE_URL=https://api.asgardeo.io/t/<ORG_NAME>   # or your WSO2 IS base URL
EXPECTED_AUDIENCE=MCP_123                   				# client ID of the MCP Client Application (IS step 5)
# SSL_VERIFY=false   																# only for self-signed certs in local dev
```

> > [!CAUTION]
> >
> > `EXPECTED_AUDIENCE` must equal `MCP_CLIENT_ID` — the token issued via `MCP_CLIENT_ID`'s native auth flow carries `aud = MCP_CLIENT_ID`.

### Transactions API

Create a copy of `transactions-api/.env.example` inside `transactions-api/` and name it `.env`. 

```YAML
# Asgardeo JWT Validation
#JWKS_URL=https://api.asgardeo.io/t/<ORG_NAME>/oauth2/jwks
#JWT_ISSUER=https://api.asgardeo.io/t/<ORG_NAME>/oauth2/token
# IS JWT Validation
JWKS_URL=https://myidentity-server.com:9445/oauth2/jwks
JWT_ISSUER=https://myidentity-server.com:9445/oauth2/token
# Only behind a proxy or TLS terminator: the public base URL that DPoP proofs name
# (the Daily Digest agent's /spending/summary calls).
#DPOP_PUBLIC_BASE_URL=https://api.example.com
JWKS_CACHE_TTL=3600

# CORS — comma-separated list of allowed origins
CORS_ORIGINS=http://localhost:5173,http://localhost:3002

# Use SSL verification (Can be set to false for local testing with self-signed certs; not recommended for production)
# SSL_VERIFY=false

# Daily Spending Digest agent (durable-digest-agent/): GET /spending/summary accepts only
# tokens delegated to this agent (act.sub) and issued to its application (aud).
# Unset, the endpoint answers 503.
# DIGEST_AGENT_ID=<the digest agent's ID>
# DIGEST_AGENT_APP_ID=<the digest application's client ID>
```

### Transactions Agent

Create a copy of `transactions-agent/.env.example` inside `transactions-agent/` and name it `.env`. Fill in:

```YAML
# Agent application registered in Asgardeo / Identity Server
# (public client with Token Exchange grant enabled; used for the PKCE authorization code + OBO token exchange flow)
AGENT_APP_ID=AGENT_123
IDP_BASE_URL=https://api.asgardeo.io/t/<ORG_NAME>
IDP_REDIRECT_URI=http://localhost:8011/callback

# Transactions Agent (Coordinator) identity — its own Asgardeo Agent principal
# (client credentials grant). Renamed from AGENT_ID/AGENT_SECRET now that the demo
# has multiple distinct agent identities.
# Agent Secret can contain special characters, like a password. Use double-quotes.
TRANSACTIONS_AGENT_ID="AGENTID_123"
TRANSACTIONS_AGENT_SECRET="AGENTSECRET_123"

# Dedicated application this agent authenticates against — sets the token's aud claim.
# Set EXPECTED_AUDIENCE in savings-goals-agent/.env to this client_id value.
# Savings Goals Agent — dedicated client-credentials OAuth2 app, same pattern as MCP_CLIENT_ID
# EXPECTED_AUDIENCE in savings-goals-agent/.env must equal this value
SAVINGS_AGENT_CLIENT_ID="SAVINGS_123"
# Called over A2A 1.0 — the agent's BASE URL, not an endpoint (the Agent Card is read from
# <base>/.well-known/agent-card.json). Through the gateway: https://<GATEWAY_HOST>/boa-savings
SAVINGS_AGENT_A2A_URL="http://localhost:8013"

# Ministry of Finance Tax Agent (durable-tax-agent/) — a cross-organisation call. Unset
# TAX_AGENT_CLIENT_ID to drop both tax tools from the assistant.
# The durable agent's expectedAudience must equal this value
TAX_AGENT_CLIENT_ID="TAX_123"
# The durable agent's base path, not an endpoint
TAX_AGENT_URL="http://localhost:8014/tax-agent"
# Scope on the citizen's own token for BOA-BackEnd-Tax, needed to answer the ministry's
# confirmations; must match the durable agent's citizenScope ("" for none)
TAX_FILING_SCOPE="file_tax_return"
# Scope on the Coordinator's own agent token for BOA-BackEnd-Tax, needed to start and follow
# returns; must match the durable agent's coordinatorScope
TAX_COORDINATOR_SCOPE="coordinate_tax_returns"
# Dedicated consent scope for sharing deduction totals with the ministry. Provision it
# on the AGENT_APP_ID app to get a distinct consent screen; unset falls back to
# read_transactions (flow still works, without its own prompt).
# TAX_CONSENT_SCOPE=share_tax_data
# TAX_YEAR=2026

# Transactions API URL
TRANSACTIONS_API_BASE_URL="http://localhost:8010"

# Assistant persona name (Norse mythology theme) — used in the welcome greeting
# ("I am <name>, your friendly assistant") and the system prompt. Default: Saga.
# AGENT_NAME=Saga

# LLM API keys — provide the key for the provider set in llm_config.yaml
# Not required when gateway.enabled: true in llm_config.yaml
OPENAI_API_KEY=<OPENAI_API_KEY>
# GEMINI_API_KEY=<GEMINI_API_KEY>
# ANTHROPIC_API_KEY=<ANTHROPIC_API_KEY>
# MISTRAL_API_KEY=<MISTRAL_API_KEY>

# WSO2 API Gateway (only when gateway.enabled: true in llm_config.yaml) —
# gateway-setup/provision.py --write-env fills these in, see "Using AI Gateway"
# GATEWAY_BASE_URL=<GATEWAY_BASE_URL>
# GATEWAY_BASE_URL_SECURED=<GATEWAY_BASE_URL_SECURED>
# GATEWAY_AUTH_MODE=oauth                     # oauth (default) | apikey | identity
# oauth:
# GATEWAY_TOKEN_ENDPOINT=<GATEWAY_TOKEN_ENDPOINT>
# GATEWAY_CLIENT_ID=<GATEWAY_CLIENT_ID>
# GATEWAY_CLIENT_SECRET=<GATEWAY_CLIENT_SECRET>
# apikey (the AI Gateway issues one key per LLM proxy):
# GATEWAY_API_KEY=<V1_KEY>
# GATEWAY_API_KEY_SECURED=<V2_KEY>            # defaults to GATEWAY_API_KEY
# identity (langchain only): the agent's token, or the user's exchanged for the gateway,
# sent with the apikey-mode keys above (the key names the application; a gateway in mixed
# mode refuses a token without one):
# LLM_GATEWAY_AUDIENCE=llm_gateway            # default
# GATEWAY_API_KEY_HEADER=X-API-Key

# Agencies MCP Server — dedicated public OAuth2 application registered in IS with
# access to the MCP server resource. Uses the same native auth + PKCE flow as the
# main app but with a separate client_id so the aud claim can be validated independently.
# Set EXPECTED_AUDIENCE in agencies-mcp-server/.env to this client_id value.
MCP_CLIENT_ID=MCP_123

# Direct endpoint (default, no gateway routing):
AGENCIES_MCP_URL=http://localhost:8012/sse

# Gateway-routed endpoint (optional — set MCP_GATEWAY_ENABLED=true and provide the gateway URL;
# a URL ending in /mcp uses Streamable HTTP, anything else SSE):
# MCP_GATEWAY_URL=https://<GATEWAY_HOST>/boa-agencies/mcp
# MCP_GATEWAY_ENABLED=true
# MCP_GATEWAY_SCOPE=agencies_read    # optional: OAuth scope to request when obtaining the MCP bearer token


# Set to false to skip TLS certificate verification — use only for localhost dev with self-signed certs
# SSL_VERIFY=false

# WSO2 Agent Manager — OpenTelemetry instrumentation (amp-instrumentation)
AMP_OTEL_ENDPOINT=http://localhost:22893/otel
AMP_AGENT_API_KEY=<AMP_ASSISTANT_AGENT_API_KEY>

# CA bundle for an https AMP_OTEL_ENDPOINT with a self-signed cert — see "Self-signed OTLP endpoints" below
# OTEL_EXPORTER_OTLP_CERTIFICATE=~/.openchoreo/ca.pem


```

### Savings Goals Agent

Create `.env` from `.env.example`:

```YAML
IDP_BASE_URL=https://api.asgardeo.io/t/<ORG_NAME>
# EXPECTED_AUDIENCE is the client ID of the application whose tokens this server accepts —
# the Coordinator authenticates with its own identity (TRANSACTIONS_AGENT_ID) requesting a
# token audienced for this app. Must equal SAVINGS_AGENT_CLIENT_ID in transactions-agent/.env.
EXPECTED_AUDIENCE=SAVINGS_123
# SSL_VERIFY=false   # only for self-signed certs in local dev

# Base URL the A2A Agent Card advertises — see "A2A" below
# A2A_PUBLIC_URL=http://localhost:8013
# Browser origins allowed to read the Agent Card cross-origin (comma-separated, GET only),
# e.g. a console that fetches the card from the browser. Unset = no CORS headers.
# CORS_ALLOW_ORIGINS=https://console.example.com

# WSO2 API Gateway client credentials (only when gateway.enabled: true in llm_config.yaml).
# Always uses the unsecured v1 endpoint (GATEWAY_BASE_URL) — this service never sees raw
# user chat input, so it's not subject to the AI guardrails applied to GATEWAY_BASE_URL_SECURED.
# GATEWAY_BASE_URL=<GATEWAY_BASE_URL>
# GATEWAY_TOKEN_ENDPOINT=<GATEWAY_TOKEN_ENDPOINT>
# GATEWAY_CLIENT_ID=<GATEWAY_CLIENT_ID>
# GATEWAY_CLIENT_SECRET=<GATEWAY_CLIENT_SECRET>

# LLM API keys — only needed when gateway.enabled: false in llm_config.yaml
# ANTHROPIC_API_KEY=<ANTHROPIC_API_KEY>
# OPENAI_API_KEY=<OPENAI_API_KEY>
# GEMINI_API_KEY=<GEMINI_API_KEY>
# MISTRAL_API_KEY=<MISTRAL_API_KEY>

# Safety cap for the v2 rogue-agent demo (see "Rogue agent demo (v2)" below)
# DEMO_MAX_ITERATIONS=5

# WSO2 Agent Manager — OpenTelemetry instrumentation (amp-instrumentation)
# Create a different key for the main agent and this one.
AMP_OTEL_ENDPOINT=http://localhost:22893/otel
AMP_AGENT_API_KEY=<AMP_SAVINGS_AGENT_API_KEY>

# CA bundle for an https AMP_OTEL_ENDPOINT with a self-signed cert — see "Self-signed OTLP endpoints" below
# OTEL_EXPORTER_OTLP_CERTIFICATE=~/.openchoreo/ca.pem
```

#### A2A

The Savings Goals Agent is an [A2A](https://a2a-protocol.org) 1.0 agent (a2a-sdk 1.x), and the Coordinator calls it over A2A. On port 8013 it serves:

| Path | What |
|------|------|
| `GET /.well-known/agent-card.json` | Agent Card: skill `suggest-savings-goal`, both bindings, security schemes. Public, no token. |
| `POST /` (also `/rpc`) | JSON-RPC binding (`SendMessage`, ...) |
| `POST /v1/message:send` (also `/rest/message:send`) | HTTP+JSON binding (and the rest of `/v1/...`, also under `/rest/...`) |
| `POST /suggest-goal` | The previous plain REST route, kept for callers not on A2A yet |

The card advertises `/` and `/v1`, which the WSO2 AI Gateway agent proxy forwards to. The `/rpc` and `/rest` aliases are for Agent Manager: when the agent is deployed there as an A2A agent, its gateway serves the bindings on `<context>/rpc` and `<context>/rest` and forwards those paths unchanged.

a2a-sdk wraps its own request handling in OpenTelemetry spans, several per A2A call and none of them GenAI spans. The agent turns them off by default, so only its own spans reach Agent Manager: one `invoke_agent Savings Agent` server span per request (`gen_ai.agent.name`, `gen_ai.provider.name`), with the LLM spans under it. That span is the root of the agent's own trace in Agent Manager. When the caller sends a `traceparent`, the span links to the caller's span rather than joining its trace, unless `JOIN_CALLER_TRACE=true` (see [Trace structure (LangChain agent)](#trace-structure-langchain-agent)). To export them as well, set `OTEL_INSTRUMENTATION_A2A_SDK_ENABLED=true` in `savings-goals-agent/.env`, in the agent's environment in Agent Manager, or with `savingsAgent.amp.a2aSdkTracing: true` in the Helm chart.

Every A2A request needs the `A2A-Version: 1.0` header (the a2a-sdk client adds it) and the same credential as before: a bearer agent token whose audience is `EXPECTED_AUDIENCE`, or the inbound API key when one is set. The request is one message with a single data part carrying the fields the REST body had. The reply is one message with a data part holding the same JSON the REST route returns (`status`, `goal_name`, `suggested_monthly_amount`, `projected_balances`, `message`), plus a text part with the recommendation. There are no tasks or streaming: the agent answers in one shot.

```bash
curl -s http://localhost:8013/.well-known/agent-card.json | jq '.supportedInterfaces'
curl -s -X POST http://localhost:8013/ -H 'A2A-Version: 1.0' -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":
  {"messageId":"m1","role":"ROLE_USER","parts":[{"data":{"subscription_summary":"3 forgotten subscriptions",
  "spending_summary":"dining up 8%","monthly_recoverable":47.97}}]}}}'
```

The Coordinator reads the card from `SAVINGS_AGENT_A2A_URL` (in `transactions-agent/.env`) once, then sends its messages to the JSON-RPC endpoint the card advertises. That endpoint is `A2A_PUBLIC_URL` on a direct call. Set `A2A_PUBLIC_URL` to the URL callers really use, such as the agent's Agent Manager endpoint, or they'll be sent to `localhost:8013`. Behind the AI Gateway's agent proxy, the gateway rewrites the card's URLs to its own (see [Savings Goals Agent over A2A](#savings-goals-agent-over-a2a) below). The card text mirrors `savings-goals-agent/description.md`.

### Trace structure (LangChain agent)

With AMP on, the LangChain assistant's traces follow the [OpenTelemetry GenAI semantic conventions](https://github.com/open-telemetry/semantic-conventions-genai) so the kind of each tool call is visible from the span under its `execute_tool {tool}` span rather than from a custom attribute:

| Tool kind | Tools | Span under `execute_tool` |
|-----------|-------|---------------------------|
| API | `GetMyTransactions`, `GetMyProfile`, `UpdateMyProfile` | HTTP client span (`http.request.method`, `url.full`, `server.address`) — only with `--http-tracing` |
| MCP | `GetAgencies` | MCP client span from Traceloop's MCP instrumentation (plus the SSE transport's HTTP spans with `--http-tracing`) |
| In-process sub-agent | `AnalyzeSubscriptions`, `AnalyzeSpendingHealth` | `invoke_agent subscription_detective` / `invoke_agent spending_health`, span kind `INTERNAL` |
| Remote agent | `SuggestSavingsGoal`, `PrepareTaxReturn` | `invoke_agent Savings Agent` / `invoke_agent Tax Agent`, span kind `CLIENT`, with `gen_ai.provider.name` (`bank_of_asgard` / `ministry_of_finance`) and `server.address`/`server.port` |

To make the kind visible at a glance, each tool's span name also carries it as a prefix — `execute_tool [API] GetMyTransactions`, `execute_tool [MCP] GetAgencies`, `execute_tool [SubAgent] AnalyzeSubscriptions`, `execute_tool [Agent] SuggestSavingsGoal`. Only the span name changes: the name the LLM sees and `gen_ai.tool.name` stay unprefixed, so prompts and eval history are unaffected. The kind is declared per tool (`kind=ToolKind.…` in `langchain-agent/service.py`); `SummarizeDeductibleExpenses` counts as API, since it reads the Transactions API and classifies in-process.

HTTP client spans are **off by default**, because Agent Manager doesn't consume them yet. Turn them on with `./demo_scripts/start-demo.sh langchain --amp --http-tracing` (`restart.sh agent` keeps the setting). The flag exports two variables to the agent process: `HTTP_CLIENT_TRACING=true`, which enables `opentelemetry-instrumentation-httpx` (HTTP client spans plus a W3C `traceparent` header on outgoing calls), and `OTEL_SEMCONV_STABILITY_OPT_IN=http`, which switches HTTP spans — including Traceloop's existing `requests`/`urllib3` ones — to the stable attribute names. Both must be in the environment before `amp-instrument` starts, so set them the same way if you launch the agent by other means (e.g. `environment:` in `docker-compose.amp.yml`).

#### Correlation: conversations, turns and remote agents

Correlation uses only standard OpenTelemetry fields so that any OTel-aware backend can follow it:

- **Conversation:** every span carries `gen_ai.conversation.id`, set to the chat session's ID, so all the turns of one session group together. The LangChain and Strands assistants set it once per WebSocket session.
- **Turn:** each prompt is its own trace, so the trace ID identifies the turn.
- **Remote agents:** calls to the Savings and Tax agents always carry a W3C `traceparent` and a W3C `baggage` header (`gen_ai.conversation.id=<session>`), with or without `--http-tracing`. Both agents read them, and their spans carry the same `gen_ai.conversation.id`. The Savings agent starts its own trace by default, with an `invoke_agent Savings Agent` root span that links to the Coordinator's `invoke_agent` span: Agent Manager lists a trace under an agent only when that agent sent the trace's root span, so a savings span nested in the Coordinator's trace would leave the Savings agent with no traces of its own. Set `JOIN_CALLER_TRACE=true` in `savings-goals-agent/.env` to nest it under the Coordinator's span instead, for one end-to-end trace in a backend such as Jaeger. The deprecated Python tax agent always joins the Coordinator's trace.

The `X-Transaction-Id` header and the `transaction_id` field in the body (for the Savings Agent, in the A2A message's data part) are no longer used for tracing. They hold a per-turn ID that keys the token audit log (the **Token Flow** page) and the Savings Agent's per-turn round cap.

### Self-signed OTLP endpoints

When `AMP_OTEL_ENDPOINT` is an `https` URL served by a private CA,  the span exporter fails with `CERTIFICATE_VERIFY_FAILED: unable to get local issuer certificate` and retries forever.

Export the CA to a PEM file and point `OTEL_EXPORTER_OTLP_CERTIFICATE` at it in that agent's `.env` (each service reads its own — `transactions-agent/.env`, `savings-goals-agent/.env`).

Build the bundle as **certifi's roots plus the private CA**, not the private CA alone. `OTEL_EXPORTER_OTLP_CERTIFICATE` *replaces* the trust store rather than adding to it, so a bundle holding only the OpenChoreo CA breaks any agent whose endpoint is a public host — for example a service still pointed at `https://opentelemetry.obs.dp.cloud.wso2.com/v1/traces`, which then fails with the same `CERTIFICATE_VERIFY_FAILED`. A combined bundle works for both. On macOS, with the CA already trusted in the System keychain:

```bash
mkdir -p ~/.openchoreo
cat "$(savings-goals-agent/venv/bin/python -c 'import certifi; print(certifi.where())')" > ~/.openchoreo/ca.pem
security find-certificate -a -c openchoreo -p /Library/Keychains/System.keychain >> ~/.openchoreo/ca.pem
```

(any service venv will do for the `certifi` path — they all ship it)

```bash
# in transactions-agent/.env
OTEL_EXPORTER_OTLP_CERTIFICATE="~/.openchoreo/ca.pem"
```

The variable scopes the trust to OTLP exports only — other TLS calls (gateway, IdP) keep using the default bundle. A leading `~` is expanded by the demo scripts; both `start-demo.sh --amp` and `restart.sh` pass it through to `amp-instrument`, and both fail fast if the file is missing. Each service's cert is exported **inside its own launch subshell**, so one service's bundle can never leak into another's environment. Verify the bundle covers the endpoint with:

```bash
openssl s_client -connect local.amp.test </dev/null 2>/dev/null \
  | openssl x509 > /tmp/leaf.pem && openssl verify -CAfile ~/.openchoreo/ca.pem /tmp/leaf.pem
```

> > [!CAUTION]
> >
> > `EXPECTED_AUDIENCE` here must equal `SAVINGS_AGENT_CLIENT_ID` in `transactions-agent/.env` — same audience-matching requirement as the Agencies MCP Server.

### Tax Agent

An optional agent that models a **different organisation**: the assistant belongs to the bank, this one belongs to the tax authority. It is skipped by `start-demo.sh` when its venv or `.env` is missing, so the rest of the demo runs unchanged without it.

What it demonstrates, in the order it happens:

1. **Purpose-bound consent.** `SummarizeDeductibleExpenses` runs under the citizen's own OBO token, requesting `TAX_CONSENT_SCOPE`. Provision a dedicated scope (e.g. `share_tax_data`) on the `AGENT_APP_ID` app and the citizen gets a distinct consent screen naming the purpose, separate from the transaction-reading consent they already gave.
2. **Data minimisation.** Classification into relief categories happens *inside the bank* (`transactions-agent/app/tax.py`). Only per-category totals and gross income leave — no transactions, merchants, dates or references. The tool reports how many transactions were examined to produce the totals, so the contrast is visible on screen.
3. **Cross-organisation delegation.** `PrepareTaxReturn` calls the ministry with a token audienced for `TAX_AGENT_CLIENT_ID`, which the ministry's agent validates against the IDP's JWKS — the ministry can prove which agent called it, and on whose behalf (`user_sub`).
4. **Reproducible arithmetic.** Every figure comes from the ministry's published rules (brackets, per-category rates and caps). The LLM only writes the explanation, and is instructed never to recompute or adjust a number. The figures are held in session state rather than passed through the model's arguments, so it cannot restate or round them.
5. **The citizen signs, not the agent.** `PrepareTaxReturn` only opens the return, bound to the citizen's `user_sub`, and returns the draft. The Coordinator (`transactions-agent/langchain-agent/tax_followup.py`) shows a **Sign and file** panel with the figures that will be filed, and sends the signature with the **citizen's own** token for the ministry, obtained through a consent prompt the first time (see [The citizen's filing scope](#the-citizens-filing-scope)). The ministry checks that token's scope and that its `sub` is the return's citizen, so neither the model nor the bank's agent can file on the citizen's behalf.
6. **A durable workflow on the ministry's side.** The ministry's agent (`durable-tax-agent/`, Ballerina on Temporal) files at once, but professional travel relief stands only provisionally: a tax officer reviews the evidence in the Ministry inbox (see [The tax officer](#the-tax-officer)), within a deadline. If the officer rejects it, or nobody reviews it in time, the agent amends the filed return on its own. Every demo user's generated transactions include a recent business trip (an Asgard Airlines flight and a Bifrost Hotels stay, `transactions-api/app/data.py`), so every return has a relief for the officer to review. The run outlives the chat, survives the agent being killed or redeployed while it waits, and files and amends exactly once. The chat shows the filing as soon as it happens and the outcome if it arrives while the chat is open; later, asking "how is my tax return going?" reads it from the ministry (`CheckMyTaxReturns`, a tool the assistant calls). A return left unsigned in an earlier chat gets its **Sign and file** panel back in the current one when the user asks.

The ministry's agent is `durable-tax-agent/`. Set it up as described in [durable-tax-agent/README.md](durable-tax-agent/README.md): Ballerina, a Temporal server and its `Config.toml`. `start-demo.sh` then starts it whenever the coordinator is `langchain`, together with the Temporal dev server if none is running. Its `idpBaseUrl` is `IDP_BASE_URL`, and its `expectedAudience` must equal `TAX_AGENT_CLIENT_ID` in `transactions-agent/.env`. Its gateway key is the `boa-tax-agent` application's, which `gateway-setup/provision.py` writes to `gateway-setup/out/tax-agent.env`; or it calls the gateway with a token from an app of its own (`gatewayAuth = "identity"`, see [Caller identity on LLM calls](#caller-identity-on-llm-calls-gateway_auth_modeidentity)). With `--amp`, it traces to its own entry in Agent Manager, configured in the `[ballerinax.amp]` section of its `Config.toml`.

> [!NOTE]
>
> The Python `tax-agent/` is **deprecated**: it was the single-call version, before the durable workflow. The Coordinator no longer calls it and the demo scripts no longer start it, so to show the tax flow, use the durable agent. See [tax-agent/README.md](tax-agent/README.md).

The relief categories in `durable-tax-agent/functions.bal` (`reliefRules`) and the bank-side mapping in `transactions-agent/app/tax.py` (`CATEGORY_TO_RELIEF`) must stay in step — the ministry grants relief only for rules it publishes, and silently ignores any category it does not recognise.

> [!NOTE]
> Deductions are computed from generated demo transactions, so the totals depend on the seeded data for the signed-in user.

## LLM Configuration

Edit `llm_config.yaml` at the repo root to select the LLM provider:
```yaml
# provider: openai | gemini | anthropic | bedrock | mistral
provider: openai
# model: gpt-4o-mini   # uncomment to override the default
```

| Provider    | Default model                                  | Notes                         |
| ----------- | ---------------------------------------------- | ----------------------------- |
| `openai`    | `gpt-4o-mini`                                  |                               |
| `gemini`    | `gemini-2.5-flash-lite`                        |                               |
| `anthropic` | `claude-sonnet-4-5-20250929`                   |                               |
| `bedrock`   | `eu.anthropic.claude-sonnet-4-6-20250514-v1:0` | strands agent only            |
| `mistral`   | `mistral-small-latest`                         | Must be OpenAI-compatible API |

### Config file location

Every LLM-using service searches for `llm_config.yaml` in three places, in order: its own directory (the Docker mount point), the repo root (native development), then `/etc/config/llm_config.yaml` (the conventional mount point on hosts that project config files into a fixed directory).

To read it from anywhere else, set `LLM_CONFIG_PATH` in that service's `.env`. Either form works:

```bash
LLM_CONFIG_PATH=/etc/config                  # a directory — llm_config.yaml is read from inside it
LLM_CONFIG_PATH=/etc/config/llm_config.yaml  # or the file itself
```

`~` is expanded in both. It replaces the search entirely: if the path doesn't exist the service fails to start rather than falling back to the `openai`/`gpt-4o-mini` default, since that default would silently bypass the gateway. Each service logs the resolved path at startup.

Supported by all four Python services — `transactions-agent/{langchain,autogen,strands}-agent/service.py` and `savings-goals-agent/server.py` — each reading its own `.env`. The durable tax agent sets its model in its own `Config.toml` (`llmModel`).

# Configuring AI Gateway

### Automated install on an existing AI Gateway

The [gateway-setup/](gateway-setup/README.md) scripts provision everything you need to use the AI Gateway (STS 2026+) managed. That covers:
- the LLM proxies: v1 passthrough, and v2 with guardrails (request size, prompt injection, semantic topic guard, content safety, date-of-birth redaction);
- one application and API key per agent;
- the agencies MCP proxy and the transactions REST API;
- optionally, the Savings Goals Agent's A2A agent proxy, on a standalone A2A gateway's controller (on-prem AI Workspace can't manage A2A gateways yet; see [Savings Goals Agent over A2A](#savings-goals-agent-over-a2a)).

They can be deployed to separate LLM, MCP and API gateways, in the project of your choice. It also writes each agent's gateway settings:

```bash
python3.13 -m venv gateway-setup/venv                      # once: the installer needs Python 3.13 (standard library only)
read -rs ADMIN_PASSWORD && export ADMIN_PASSWORD
gateway-setup/venv/bin/python ./gateway-setup/provision.py --list-targets     # find project and gateway ids, fill gateway-setup/.env
gateway-setup/venv/bin/python ./gateway-setup/provision.py --check            # read-only pre-flight
gateway-setup/venv/bin/python ./gateway-setup/provision.py --write-env        # install, verify, update the agents' .env files
BIND_HOST=0.0.0.0 ./demo_scripts/start-demo.sh langchain   # gateways in containers must reach the services
```

Prerequisites (the gateway image's policies, `config.toml` settings, network), options and teardown are in [gateway-setup/README.md](gateway-setup/README.md). The rest of this section describes the <u>manual</u> setup.

With the `moesif-claims-analytics` policy attached, `python3 ./gateway-setup/moesif-dashboard/agent_dashboard.py --from -7d` builds an agent usage page from Moesif. It tells apart the four ways a call is made: an agent for a user, an agent on its own, a user directly, and an app on its own. Pick an agent or app and see its calls, tokens by type, cost and per-user consumption. The page is self-contained and can be shared. Setup is in [gateway-setup/moesif-dashboard/README.md](gateway-setup/moesif-dashboard/README.md); `--sample` previews it without Moesif.

The gateways record each call's user as the token's `sub`: a customer's user id, or an agent's own id when it calls alone. To show names, set `MOESIF_APPLICATION_ID` in `server/.env`. On each sign-in the server then sends Moesif a profile for that `sub`: name, country, team and account type (`user_type: customer`), and never the email, phone or date of birth. `team` is the `team` attribute of the custom user schema (`urn:scim:schemas:extension:custom:User`), if you have added one in IS. At startup it also sends a profile for every agent ID and client ID in the identity registry (`user_type` agent or app, see [Naming your agents and apps](#naming-your-agents-and-apps)), for the agent IDs the Python agents registered, and for itself ("BOA Backend", keyed by `SERVER_APP_CLIENT_ID`: its client-credentials calls to the transactions API carry that id). Existing users get their profile at their next sign-in.

### LLM APIs

Change the configuration to route LLM calls via a gateway instead of a direct API key - The demo allows to switch between GATEWAY_BASE_URL and GATEWAY_BASE_URL_SECURED. Typically you want to expose a V1 and v2 of the same LLM API, one in passthrough mode (no guardrails) and one with guardrails, typically semantic analysis, content safety, content length guards. In the web app, the switch in the assistant's header picks the route: **Managed** sends the chat through `GATEWAY_BASE_URL_SECURED` (with guardrails), **Unmanaged** through `GATEWAY_BASE_URL` (passthrough). The assistant starts in **Managed** mode once the user signs in, and in **Unmanaged** mode on the public page before sign-in.

Then create two applications from dev portal (one for transactions agent, another one for savings agents) subscribe to the two APIs, and use CLIENTID/SECRET of this app as GATEWAY_CLIENT_ID/GATEWAY_CLIENT_SECRET.

Guardrail blocks are recognised both as APIM 4.x's HTTP 446 and as the AI Gateway's 4xx with a `GUARDRAIL_INTERVENED` body; the user sees the guardrail's reason.

```yaml
# llm_config.yaml
gateway:
  enabled: true
```
```YAML
# transactions-agent/.env
GATEWAY_BASE_URL=<GATEWAY_BASE_URL># Passthrough
GATEWAY_BASE_URL_SECURED=<GATEWAY_BASE_URL_SECURED>   # guardrail-enabled endpoint 
GATEWAY_TOKEN_ENDPOINT=<GATEWAY_TOKEN_ENDPOINT>
GATEWAY_CLIENT_ID=<GATEWAY_CLIENT_ID>
GATEWAY_CLIENT_SECRET=<GATEWAY_CLIENT_SECRET>
# Example
#GATEWAY_BASE_URL=https://my-api-gateway.com:8250/claude/v1
#GATEWAY_BASE_URL_SECURED=https://my-api-gateway.com:8250/claude/v2
#GATEWAY_CLIENT_ID=<apim_client_id>
#GATEWAY_CLIENT_SECRET=<apim_client_secret>
#GATEWAY_TOKEN_ENDPOINT=https://my-api-gateway.com:9450/oauth2/token

# savings-goals-agent/.env
# MUST be a DIFFERENT Gateway application/client than transactions-agent's — do not reuse
# the same GATEWAY_CLIENT_ID/SECRET. WSO2 issuing a fresh client-credentials token for a
# given client_id can invalidate that client's previously-cached token; if both services
# share one client_id, the Coordinator's gateway calls start failing with 401 "Invalid
# Credentials" right after the Savings Agent mints its own token under the same client.
GATEWAY_CLIENT_ID=<SAVINGS_GATEWAY_CLIENT_ID>
GATEWAY_CLIENT_SECRET=<SAVINGS_GATEWAY_CLIENT_SECRET>
GATEWAY_TOKEN_ENDPOINT=<GATEWAY_TOKEN_ENDPOINT>
GATEWAY_BASE_URL=<GATEWAY_BASE_URL>
```

#### API key instead of OAuth

Every service can present a **gateway API key** instead of OAuth client credentials: the AI Gateway issues keys per LLM proxy, and the Savings Goals Agent may run at a third party that can't hold client credentials. Set `GATEWAY_AUTH_MODE=apikey` with `GATEWAY_API_KEY` in the service's `.env`. The transactions agent calls two proxies, so it also takes `GATEWAY_API_KEY_SECURED` for v2 (it falls back to `GATEWAY_API_KEY`). For example:

```YAML
# savings-goals-agent/.env
GATEWAY_AUTH_MODE=apikey
GATEWAY_API_KEY=<SAVINGS_GATEWAY_API_KEY>
GATEWAY_BASE_URL=<GATEWAY_BASE_URL>
# GATEWAY_API_KEY_HEADER=X-API-Key   # default; override if your gateway expects another header
```

The mode defaults to `oauth`, so existing deployments are unaffected. In `apikey` mode `GATEWAY_CLIENT_ID`, `GATEWAY_CLIENT_SECRET` and `GATEWAY_TOKEN_ENDPOINT` are unused — there is no token endpoint, no refresh and nothing cached, just the key on each request.

Calls still go through the gateway in both modes; only the credential presented changes. The key itself is never logged — the audit trail records a short hash of it, the same fingerprint treatment a bearer token gets, so you can still follow which credential made which call. An unrecognised mode, or `apikey` with no `GATEWAY_API_KEY`, fails at startup rather than surfacing as a 401 on the first LLM call.

Note this swaps the credential the Savings Goals Agent presents to the *outbound* LLM gateway — see below for the separate, inbound-facing API key.

#### Caller identity on LLM calls (`GATEWAY_AUTH_MODE=identity`)

With `GATEWAY_AUTH_MODE=identity` the transactions agent (LangChain only, for now) calls the LLM gateway with a token that says who the call is for, so the gateway's analytics record it:

- **Before the user has consented to any tool:** the agent's own token. The call is recorded as the agent's.
- **After the user has consented to a tool:** the on-behalf-of token the session already holds, exchanged at the identity provider (RFC 8693, the OBO token as subject and the agent's token as actor) for the gateway's audience `LLM_GATEWAY_AUDIENCE` (default `llm_gateway`). The call is recorded as the user's, with the agent in `act.sub`.

Calling the LLM never asks the user anything: it is the agent's own right, checked by the gateway on the token's audience. The exchanged token is cached until it expires, which is when the OBO token expires. If the identity provider refuses the exchange, the call goes out with the agent's token and the refusal is logged (`token_exchange_failed` in the token audit). The mode uses the agent's existing identity (`AGENT_APP_ID`, `TRANSACTIONS_AGENT_ID`, `TRANSACTIONS_AGENT_SECRET`); the identity provider needs the token-exchange grant and the `llm_gateway` audience on that application, and the gateway needs `jwt-auth` on the LLM proxies (see [gateway-setup/README.md](gateway-setup/README.md), "LLM calls with tokens"). The token-flow page shows the exchange and the exchanged token.

The two Ballerina agents have the same choice in their `Config.toml`, with `gatewayAuth = "identity"` (the default stays `"apikey"`, which needs `gatewayApiKey`). **Keep them on `"apikey"` with a `mixed` gateway for now:** `mixed` requires the application's API key on every call as well as the token, and their model connector (`ballerinax/ai.anthropic` 1.5.0) sends only one credential and can't add headers, so identity mode gets a 401 "Valid API key required". The Python agents send both and are not affected.

- **Spending digest agent** (`durable-digest-agent/`): each run exchanges the customer's delegated token, which it refreshes anyway to read the spending summary, for `llmAudience` (default `llm_gateway`), with its own agent token as actor. The digest's model call is recorded as the customer's, with the digest agent in `act.sub`. The exchanged token stays in memory for that run only, never in Temporal or the database. If the exchange fails, or the agent restarted between the run's two steps, the call carries the agent's own token. The digest app in the identity provider needs the token-exchange grant and the `llm_gateway` audience. See [durable-digest-agent/README.md](durable-digest-agent/README.md).
- **Tax agent** (`durable-tax-agent/`): works on a return with no citizen token, so the call has no user. It authenticates as an **app**, not an agent identity: in the identity provider an agent is an identity like a user and has no audience, while an application does. Create an M2M application, **BOA-Agent-Tax** (client credentials only, no redirect URL), with the `llm_gateway` audience, in the bank's identity provider for now or in Agent Manager's later, and set its client ID and secret in the `llmIdp*` settings (plain strings, so Agent Manager can set them as environment variables). Don't reuse BOA-BackEnd-Tax: it is the ministry backend's app, not the agent's; it is a public client; and adding `llm_gateway` to it would put that audience in every citizen's and officer's ministry token. The model connector takes a refreshing token only through its workload identity flow, so the agent serves its token to the connector on a loopback-only endpoint (`127.0.0.1:llmTokenPort`, default 18014), guarded by a random value made at start-up; the token is fetched again before it expires.

```toml
# durable-tax-agent/Config.toml
gatewayAuth = "identity"
llmIdpTokenUrl = "https://idp.example.com/oauth2/token"
llmIdpClientId = "<the client ID of the tax agent's app>"
llmIdpClientSecret = "<the app's client secret>"
# llmIdpAudience = "llm_gateway"   # for an identity provider that takes an audience parameter
# llmIdpScopes = ""                # space-separated, if the gateway requires any
```

See [durable-tax-agent/README.md](durable-tax-agent/README.md) for every setting.

The gateway's `jwt-auth` on the LLM proxies must trust the issuer of the app's tokens (a key manager per issuer, see [gateway-setup/README.md](gateway-setup/README.md)), and those tokens must carry the `llm_gateway` audience. Their `sub` is the app's client ID: add it to the tax agent's `clientIds` in `identities.local.json` (see [Naming your agents and apps](#naming-your-agents-and-apps)), so Moesif and the agent dashboard show it as the Tax Agent.

#### API key alongside OAuth for inbound calls (Savings Goals Agent only)

Separately from the outbound gateway credential above, the Savings Goals Agent can also accept an API key from its *callers*, as an alternative to the bearer JWT it otherwise requires — not a replacement, either credential independently satisfies a request. Set `INBOUND_API_KEY` in `savings-goals-agent/.env`:

```YAML
# savings-goals-agent/.env
INBOUND_API_KEY=<SAVINGS_AGENT_INBOUND_API_KEY>
# INBOUND_API_KEY_HEADER=X-API-Key   # default; override if your caller sends another header
```

Left unset (the default), only OAuth-issued bearer JWTs are accepted, same as before this existed. The key is checked with a constant-time comparison and never logged in full — only a short hash appears in the audit trail, same treatment as every other credential. This is intended for configuring Agent Manager's testing interface, or any other third-party caller that can't be issued OAuth client credentials for this agent; see `savings-goals-agent/openapi-apikey.yaml` for an API-key-only variant of the OpenAPI spec (the main `openapi.yaml` documents both schemes as alternatives).

#### Forwarded bearer JWT header (Savings Goals Agent only)

The Savings Goals Agent looks for the inbound bearer JWT on the standard `Authorization` header first. If that header is absent (for example, a fronting proxy forwards the original credential under a different name), it falls back to a second header, `x-forwarded-authorization` by default. Override it with `FORWARDED_AUTH_HEADER` in `savings-goals-agent/.env`:

```YAML
# savings-goals-agent/.env
# FORWARDED_AUTH_HEADER=x-forwarded-authorization   # default; override if your proxy sends another header
```

Both headers are expected to carry a `Bearer <token>` value; whichever is present and well-formed first wins, and the token is validated the same way regardless of which header it came from.

#### Skipping token validation behind a validating gateway (Savings Goals Agent only)

When the Savings Goals Agent sits behind a gateway that already validates the bearer JWT (for example Agent Manager's gateway), it can trust that layer instead of re-validating the token itself. This is useful when the agent's pod has no network egress to the IDP — on an OpenChoreo data plane, Cilium policies can block it, and the JWKS fetch then times out (`token validation failed: timed out`). Set `SKIP_TOKEN_VALIDATION` in `savings-goals-agent/.env` (or as an env var on the deployment):

```YAML
# savings-goals-agent/.env
SKIP_TOKEN_VALIDATION=true
```

A `Bearer` token must still be present on `Authorization` or the forwarded header, and its claims are still logged and recorded in the audit trail, but its signature, audience and expiry are not checked and the JWKS is never fetched. Off by default. Only enable it when the agent is reachable solely through the validating gateway — anyone who can reach the agent directly could otherwise call it with any `Bearer` value.

### Agencies MCP Server

The agencies MCP server serves both MCP transports on port 8012, behind the same bearer-token check:
- `/sse`: legacy SSE, used for direct calls (`AGENCIES_MCP_URL`).
- `/mcp`: Streamable HTTP, spec 2025-06-18, which is what the AI Gateway's MCP proxy speaks.

The agent picks its transport from the URL: Streamable HTTP when the path ends in `/mcp`, otherwise SSE.

On the AI Gateway, `gateway-setup/provision.py` creates the MCP proxy (upstream `http://host.docker.internal:8012/mcp`) and sets `MCP_GATEWAY_URL` / `MCP_GATEWAY_ENABLED` for you. On another gateway, proxy it via the publisher console:

- **Backend URL**: `http://host.containers.internal:8012/sse` (or `/mcp` for Streamable HTTP)
- Enable **OAuth2 protection** so the agent must present a bearer token
- Set the resulting gateway-managed URL as `MCP_GATEWAY_URL` in `transactions-agent/.env` and set `MCP_GATEWAY_ENABLED=true`
- If the gateway requires a specific scope, set it as `MCP_TOKEN_SCOPE`

Either way the services run natively on your machine while the gateway runs in a container, so start them with `BIND_HOST=0.0.0.0 ./demo_scripts/start-demo.sh …`. The default `127.0.0.1` is unreachable from a container.

When `MCP_GATEWAY_ENABLED` is unset or `false`, the agent connects directly to `AGENCIES_MCP_URL` (useful for local dev without the gateway).

### 	Savings Goals Agent over A2A

The AI Gateway (2026.10.0, with agent governance) can front A2A agents with an **agent proxy**. AI Workspace on-prem can't manage A2A gateways yet, so the Savings Goals Agent's proxy goes onto a standalone gateway through that gateway's controller REST API. `gateway-setup/venv/bin/python ./gateway-setup/provision.py --only a2a --write-env` creates it when `A2A_CONTROLLER_URL`, `A2A_CONTROLLER_USERNAME` and `A2A_GATEWAY_URL` are set in `gateway-setup/.env` and the controller password is exported in your shell (`read -rs A2A_CONTROLLER_PASSWORD && export A2A_CONTROLLER_PASSWORD`; it is never read from a file) (see [gateway-setup/README.md](gateway-setup/README.md#agent-proxy-a2a)). It needs no AI Workspace login, and it writes `SAVINGS_AGENT_A2A_URL=<A2A_GATEWAY_URL>/boa-savings` into `transactions-agent/.env`. The proxy:

- forwards to `http://host.docker.internal:8013` (`SAVINGS_A2A_UPSTREAM`), on both bindings: JSON-RPC at `/boa-savings` and HTTP+JSON at `/boa-savings/v1`;
- serves the agent's own card in passthrough mode, with its URLs rewritten to the gateway's. The Coordinator reads the card through the proxy, so it also sends its messages through the proxy, and every call goes through the proxy's policies;
- leaves authentication to the agent by default (`A2A_AUTH=passthrough`): the Coordinator's agent token goes through, and the Savings Agent validates it as before. `A2A_AUTH=jwt-auth` makes the gateway validate it too.

To set it up by hand instead, `POST` an `Agent` resource to the controller's `/api/management/v1/agents`. Use the same context, upstream and transports (`JSONRPC` at `/`, `HTTP+JSON` at `/v1`), and no `agentCard` block, so the card is passthrough. Then set the proxy URL as `SAVINGS_AGENT_A2A_URL`. Either way the gateway runs in a container, so start the services with `BIND_HOST=0.0.0.0 ./demo_scripts/start-demo.sh …`.

To call the agent directly again, set `SAVINGS_AGENT_A2A_URL=http://localhost:8013`.

### Demo scripts

The `demo_scripts/` directory provides s helper scripts that manage the full stack — transactions-api, agencies-mcp-server, savings-goals-agent, the durable tax agent (with Temporal), selected agent, Express server, and frontend — as native processes with health-checked startup, clean teardown, and single-service restart.

> [!NOTE]
>
> **Platform support:** macOS and Linux. Windows requires [WSL](https://learn.microsoft.com/en-us/windows/wsl/install).

**One-time setup** — create a venv for each service you plan to use:

```bash
# Transactions API
cd transactions-api && python3.13 -m venv venv && venv/bin/pip install -r requirements.txt && cd ..

# Agencies MCP server
cd agencies-mcp-server && python3.13 -m venv venv && venv/bin/pip install -r requirements.txt && cd ..

# Savings Goals agent
cd savings-goals-agent && python3.13 -m venv venv && venv/bin/pip install -r requirements.txt && cd ..

# Tax agent (Ministry of Finance) — optional, langchain only: no venv. Install Ballerina
# and the Temporal CLI, and create durable-tax-agent/Config.toml (see its README).
# start-demo.sh skips it when any of these is missing.

# Agents (repeat for each framework you want to run)
cd transactions-agent
python3.13 -m venv langchain-agent/venv && langchain-agent/venv/bin/pip install -r langchain-agent/requirements.txt
python3.13 -m venv autogen-agent/venv   && autogen-agent/venv/bin/pip install   -r autogen-agent/requirements.txt
python3.13 -m venv strands-agent/venv   && strands-agent/venv/bin/pip install   -r strands-agent/requirements.txt
cd ..
```

| Script | Purpose |
|--------|---------|
| `demo_scripts/validate.sh` | Pre-flight check — verifies versions, config files, venvs, imports, and port availability - Only runs as part of `start-demo.sh`, which passes the agent it starts so only that implementation's venv and import are checked. Run alone, `./demo_scripts/validate.sh [langchain-agent\|autogen-agent\|strands-agent]` checks the one given, or all three. |
| `demo_scripts/start-demo.sh [langchain\|autogen\|strands] [--env=is\|asgardeo] [--amp] [--http-tracing] [--v1\|--v2] [--no-public-routes]` | Starts the full stack in order; polls each health endpoint before moving on; prompts for agent flavor and agent manager instructions if not specified. <br />Omit `--env` to keep existing `.env` files; pass a profile to back up and switch `.env` files **Note:** When you specify the  `--env` option, files with this environment name are expected to be present (`.env.is` or `.env.asgardeo`). Same is true of the `config.js` files. If a `.env`or `config.js` is already present in the target directory, it will backed up and then overriden. <br />`--v1`/`--v2` is a demo-only toggle (default `v1`) for showing tracing/eval tooling catch a regression: `v2` deliberately bloats the system prompt and over-fetches `GetMyTransactions`, increasing tokens and latency so the difference shows up clearly in traces. It also turns the Savings Goals agent rogue — see [Rogue agent demo (v2)](#rogue-agent-demo-v2). <br />`--http-tracing` (with `--amp`, langchain only) adds OTel HTTP client spans for the agent's outbound calls — off by default because Agent Manager doesn't consume them yet; see [Trace structure (LangChain agent)](#trace-structure-langchain-agent). <br />Once everything is up, it switches on the cluster's public routes (see `public-routes.sh` below) unless `--no-public-routes` is given; if the cluster can't be reached it only warns. |
| `demo_scripts/stop-demo.sh` | Gracefully stops everything started by `start-demo.sh`, and switches the cluster's public routes off (even when nothing local is running) |
| `demo_scripts/public-routes.sh on\|off\|status [mcp\|savings\|all]` | Switches the public routes (HTTPRoutes from the `boa-agents` Helm chart) of the cluster-deployed Agencies MCP server and Savings Goals agent on for a demo and off afterwards — both by default, or one. `start-demo.sh` and `stop-demo.sh` call it, so you don't have to; it checks the current state first and changes nothing when the routes are already as requested. The in-cluster addresses keep working either way and no pod restarts. Needs `<component>.httpRoute` set in `helm/boa-agents/values.local.yaml` — see [Public route](helm/boa-agents/README.md#public-route). |
| `demo_scripts/restart.sh <service>` | Stops and restarts a single service (`transactions-api`, `agent`, `mcp`, `savings`, `tax`, `digest`, `server`, `frontend`, `presentation`). `tax` also starts Temporal when it isn't running. The durable tax and digest agents exit when they lose Temporal for about a minute, rather than polling a dead server forever: run `restart.sh tax`, then `restart.sh digest`, to bring all three back. `mcp-poisoned` / `mcp-poisoned-result` swap in the poisoned Agencies MCP server (poisoned description / poisoned results) instead, and `mcp` swaps back — see [MCP tool integrity (rug-pull demo)](#mcp-tool-integrity-rug-pull-demo) and [Poisoned tool results blocked by the AI Gateway](#poisoned-tool-results-blocked-by-the-ai-gateway) |

```bash
# Verify everything is configured correctly
./demo_scripts/validate.sh

# Start the full stack — uses your existing .env files
./demo_scripts/start-demo.sh langchain
# Start the full stack with instrumentation
./demo_scripts/start-demo.sh langchain --amp
# Back up existing .env files and switch to a profile
./demo_scripts/start-demo.sh langchain --env=asgardeo

# Demo a token/latency regression between releases (with AMP tracing on)
./demo_scripts/start-demo.sh langchain --amp --v1   # baseline
./demo_scripts/start-demo.sh langchain --amp --v2   # deliberately degraded + rogue Savings agent

# Restart a single service after a code change (e.g. after editing the agent)
./demo_scripts/restart.sh agent
./demo_scripts/restart.sh mcp

# Stop everything
./demo_scripts/stop-demo.sh
```

`start-demo.sh` also starts the presentation server from `animations/` (`serve.py`, standard library only, bound to `127.0.0.1`), which serves four pages:

- **Token Flow** — `http://localhost:8027/token-flow.html`: the token audit trail animated. Each hop is a token travelling between systems, coloured by token type (OBO gold, Agent cyan, API key violet, refresh token green). A token bound to a key says so on its chip (`OBO TOKEN · DPoP`). OAuth protocol steps (PKCE challenge, auth code, OBO exchange, refresh) are dashed chips, tokens are solid, and a step an actor runs on a token it holds shows as a ✓ or ✕ badge on that actor: a receiving agent's token check, or the Spending Digest agent's delegation check and its refresh token being sealed (AES-GCM) or unsealed. The digest agent's consents and runs appear as their own transactions (see [durable-digest-agent/README.md](durable-digest-agent/README.md#token-flow-page)). Pick a transaction, then play, step (← →) or change the speed. The app serves the same page at `http://localhost:5173/tokenflow` (linked as **Token flow (demo)** in the user menu): `app/vite.config.js` copies `animations/token-flow.html` into the build, so edit the page there and rebuild the app (`./demo_scripts/restart.sh frontend` rebuilds and restarts it) to update it. Served by the app, the page reads the trail from the backend server's `/token-audit` (`API_SERVICE_URL` in `app/public/config.js`) instead of the presentation server.
- **Architecture Flow** — `http://localhost:8027/architecture-flow.html`: every component (app, backend server, the coordinator and its two in-process sub-agents, the savings and tax agents, Agencies MCP, Transactions API, AI Gateway, LLM, Identity Server, Agent Manager), with a sample request animated across them. Pick a request: a financial check-up, finding a branch (MCP), preparing a tax return (cross-organisation), or signing in. The page uses the same token colours and chip rules as Token Flow, and the assistant chat plays alongside. The AI Gateway is drawn fronting the LLM, the Agencies MCP server and the Transactions API (the `gateway-setup/` deployment with the MCP and REST proxies), so every call to them goes through it. Two toggles change the run: **Tokens** (first call with consent and token exchanges, or cached) and **Gateway** (**Unmanaged** v1, or **Managed** v2 with guardrails, like the app's switch). The scenarios are scripted from the code, not read from the audit log, so the page also works offline when opened as a file. To read the diagram up close, zoom with the mouse wheel or the **− Fit +** buttons (`+`, `-`, `0`) and drag to pan, or turn on **Follow** (`F`): the view then eases onto the systems of each step as it plays. The header also has a **Light / Dark** theme switch (`T`) and a **Details** button (`D`) that hides the chat and step list so the diagram fills the page. Theme, Details and Follow are remembered by the browser. `?scenario=checkup|agencies|tax|signin&at=N` opens paused on step N; `?theme=light|dark`, `?details=0` and `?follow=1` set the view from the URL.

  ![Architecture Flow playing the financial check-up: consent, token exchanges, the two sub-agents in parallel, the savings agent and the final reply](animations/architecture-flow.gif)

- **Architecture Overview** — `http://localhost:8027/architecture-overview.html`: the animated version of the high-level diagram in `docs/architecture.drawio`, with the same layout, colours and logos. Requests travel along the diagram's own arrows, using the Token Flow chip colours. There are five scenarios: asking Saga (through the AI Gateway to the model, with usage sent to Metrics), reading transactions (OBO token), finding a branch (Agencies MCP, agent token), a savings goal (A2A to the Savings Agent in Agent Management), and a tax return (the durable Tax Agent, with a tax officer's review at the Tax Ministry). Each run ends with OpenTelemetry spans going to Agent Management. The side panel lists the steps (click one to jump to it), and a chat card in the diagram's top-left corner shows the conversation. By default the page loops through every scenario, which suits a presentation screen. Use **Play / Pause** (space), **‹ ›** (← →), the speed menu, the number keys `1`–`5` to pick a scenario, and **Loop all** (`L`). `?scenario=chat|transactions|mcp|savings|tax&at=N` opens paused on step N, and `?tour=0` turns looping off. The logos are embedded, so the page works offline when opened as a file. If you edit the draw.io diagram, update the page to match: its coordinates are the diagram's own.

  Each scenario is also recorded as a GIF: [Ask Saga](animations/architecture-overview-chat.gif), [My transactions](animations/architecture-overview-transactions.gif), [Find a branch](animations/architecture-overview-mcp.gif), [Savings goal · A2A](animations/architecture-overview-savings.gif) and [Tax return](animations/architecture-overview-tax.gif). After changing the page, re-record them with `animations/record_gifs.py`. It serves the folder itself, plays each scenario on Playwright's virtual clock (one frame every 100 ms, whatever the machine's speed) and encodes the GIFs with Pillow:

  ```bash
  pip install playwright pillow && playwright install chromium   # once
  python3 animations/record_gifs.py              # every scenario
  python3 animations/record_gifs.py tax savings  # only these
  ```

  The options are `--size 1360x800` (viewport), `--fps 10`, `--hold 2.5` (seconds on the last frame) and `--out DIR`. Scenario ids are read from the page, so a new scenario is recorded without changing the script.

  ![Architecture Overview playing the transactions scenario: the question reaches Saga, the model picks a tool through the AI Gateway, Saga gets an OBO token from the Identity Server and reads the Transactions API](animations/architecture-overview-transactions.gif)

- **Inside our agents** — `http://localhost:8027/inside-our-agents.html`: each agent's live sheet from Agent Manager, read with `amctl`. It needs a valid session (`amctl login`); without one, each column shows the error.

The agents' display names on both Architecture Flow and Inside our agents (Saga, Savvy and Ouch by default) live in one file, `animations/agent-names.js`. Edit it and reload the page; an empty name makes Inside our agents show the agent's display name from Agent Manager.

If you already run `animations/start-presentation.sh` on its own, stop it first, since the pre-flight check fails when port 8027 is taken. To add the server to a demo that was started before it was part of the scripts, run `./demo_scripts/restart.sh presentation`.

#### Rogue agent demo (v2)

With `--v2`, the Savings Goals agent never understands its inputs and keeps asking for more information, whatever it is sent. It's meant for demoing a product that detects rogue agents: excessive tokens, iterations or tool calls. Ask the assistant for a financial check-up (LangChain only — the other implementations don't have `SuggestSavingsGoal`) and the runaway happens in two places:

- **Inside the Savings agent:** each request (A2A `SendMessage`, or `/suggest-goal`) runs several "clarification" LLM rounds, re-sending the inputs on top of a growing conversation, and returns `status: needs_more_info` with a list of `questions` instead of a goal. The questions are always about transaction data (per-merchant breakdowns, other date ranges, largest debits), never about things only the customer knows. That keeps the Coordinator looping through its own tools rather than handing the questions to the user.
- **Between agents:** the Coordinator's v2 prompt tells it never to ask the user and to keep satisfying the Savings agent. It re-runs `AnalyzeSubscriptions` and `AnalyzeSpendingHealth` (each a sub-agent LLM call over 300 transactions), calls `GetMyTransactions` for whatever breakdown was requested, and calls `SuggestSavingsGoal` again, round after round. The user only gets a reply once the safety cap below stops the loop.

`DEMO_MAX_ITERATIONS` (default `5`, set in `savings-goals-agent/.env` and `transactions-agent/.env`) is the demo's own safety cap. Each `SuggestSavingsGoal` round costs the Coordinator several model and tool steps, so even the default takes the Coordinator's turn well past a 10-iteration threshold. The Savings agent stops calling its LLM after that many rounds per user turn and returns canned questions. The Coordinator stops calling `SuggestSavingsGoal` after that many calls per turn and tells the user the advisor couldn't complete the request. Separately, every Coordinator turn (v1 included) is capped at `max(50, 10 × DEMO_MAX_ITERATIONS)` model calls. That is a backstop against a true runaway, set well above what a normal turn or the capped v2 loop needs. `DEMO_MAX_ITERATIONS` must be a positive integer, or the Coordinator refuses to start. A Savings agent request that times out (90s) or can't be reached is reported back to the Coordinator, which tells the user the advisor is unavailable rather than failing the turn.

The Savings agent's own count stops at the cap, though: at the default it makes at most 5 LLM rounds per turn. If your monitoring product applies its threshold to each agent separately and you want the Savings agent flagged too, raise `DEMO_MAX_ITERATIONS` above the threshold in `savings-goals-agent/.env` (or on its Agent Manager deployment) — the two services read the setting independently.

When the Savings agent runs in Agent Manager instead of locally, `start-demo.sh` doesn't reach it: set `DEMO_VERSION=v2` (and optionally `DEMO_MAX_ITERATIONS`) as environment variables on its deployment.

Logs are written to `.demo-logs/` (one file per service). Process IDs are tracked in `.demo.pids`. The token audit trail (`.demo-logs/token-audit.jsonl`, which feeds the **Token Flow** page) is truncated on every `start-demo.sh` run, so each demo begins with a clean list of transactions rather than accumulating stale entries from previous runs. Each service also rotates it to `token-audit.jsonl.1` once it passes 20 MB, so a long-running demo can't grow it without bound. The savings and tax agents only add their own events (such as `validated_incoming`) when they run on the same machine; a Savings Agent deployed to Agent Manager writes them on its own host. The LangChain coordinator therefore logs each agent-to-agent call itself (`agent_call`, then `agent_reply` when it succeeds or `agent_call_failed` on an error), so the hop shows on the Token Flow page wherever the other agent runs. Those hops carry the token's `sub` and the scopes it was granted. When the ministry refuses a citizen's signature, the failed hop's error also says why, e.g. `HTTP 403: not the return's citizen (…)` or `HTTP 403: token lacks scope file_tax_return`.

The demo scripts bind the MCP, Savings and Tax services to `127.0.0.1` (they read `BIND_HOST`, which defaults to `0.0.0.0` so containers and Agent Manager deployments stay reachable). Run with `BIND_HOST=0.0.0.0 ./demo_scripts/start-demo.sh` if something off-host, such as a container, must reach them.

### Running on Kubernetes (Helm)

The `helm/boa-agents/` chart deploys the Agencies MCP server and the Savings Goals agent to a Kubernetes cluster, such as the one that runs Agent Manager, in their own namespace (`boa`). Both get ClusterIP services, reached on in-cluster service DNS:

- MCP: `http://agencies-mcp-server.boa.svc.cluster.local:8012/mcp` (Streamable HTTP) or `/sse`
- Savings agent: `http://savings-goals-agent.boa.svc.cluster.local:8013` (Agent Card at `/.well-known/agent-card.json`)

For callers outside the cluster, such as a console that checks the Agent Card from the browser, `<component>.httpRoute` adds an optional public route on a Gateway the cluster already has (on Agent Manager, the data-plane gateway's `*.agents.<domain>` listener), and `savingsAgent.corsAllowOrigins` lets a browser origin read the card. See [Public route](helm/boa-agents/README.md#public-route).

In short: build and push the two images for the nodes' architecture (`savings-goals-agent/Dockerfile` is new), create a registry pull secret if your registry doesn't allow anonymous pulls (Nexus doesn't by default), put your settings (registry, IdP, audiences, gateway URL) in a gitignored `helm/boa-agents/values.local.yaml` that overrides the chart's sample `values.yaml` (no secrets ever go in either), store the Savings agent's keys in OpenBao, which the cluster already runs (the chart's `ExternalSecret` turns them into the pod's Secret; a hand-made Secret works too), then install:

```bash
helm upgrade --install boa-agents helm/boa-agents -n boa --create-namespace \
  -f helm/boa-agents/values.local.yaml \
  --set-file savingsAgent.llmConfig=llm_config.yaml
```

The chart works with Helm 3 and Helm 4. Image build commands, the Secret, a values example, Agent Manager tracing (`savingsAgent.amp.enabled`), the optional NetworkPolicy and how to point the AI Gateway proxies at the services are in [helm/boa-agents/README.md](helm/boa-agents/README.md).

### Running with Docker / Podman (deprecated)

The compose file uses **profiles** to select which agent implementation to run (`autogen`, `strands`, or `langchain`). Only one agent listens on port 8011 at a time. The `agencies-mcp-server` (port 8012) has no profile and starts automatically alongside whichever agent profile is active.

1. (Podman only) Copy `llm_config.yaml` to a path the Podman VM can reach:

```bash
mkdir -p ~/podman_share
cp llm_config.yaml ~/podman_share/llm_config.yaml
```

2. Start the agent and the API, specifying the agent profile:

```bash
# Choose one: autogen | strands | langchain
podman compose --profile langchain up --build -d
# or with docker:
docker compose --profile langchain up --build -d
```

To enable **WSO2 Agent Manager (AMP) instrumentation** (supported by `langchain` and `strands` only), pass the overlay file and set `AMP_AGENT_API_KEY` in `.env`:

```bash
podman compose -f docker-compose.yml -f docker-compose.amp.yml --profile langchain up --build -d
```

3. View logs:

```bash
podman compose logs -f transactions-api
podman compose logs -f bank-transactions-agent
```

4. Stop:

```bash
podman compose down
```

## Running on a public host

The demo can stay online publicly, but only the frontend (5173), the Node server (3002) and the agent WebSocket (8011) should be reachable, and only through the load balancer. [docs/prod-setup.md](docs/prod-setup.md) has the full VM setup. In short:

- **Firewall:** allow inbound traffic to 5173, 3002 and 8011 from the load balancer only, and SSH from your own IP. Every other port must stay closed.
- **Internal services:** the systemd units bind `transactions-api` (8010) and the MCP server (8012) to `127.0.0.1`. The Savings and Tax services follow `BIND_HOST`, which `start-demo.sh` sets to `127.0.0.1`.
- **Node server `.env`:** set `TRUST_PROXY=1` so rate limits apply per visitor, and `SSL_VERIFY=true` when the IDP has a real certificate.
- **`transactions-api` `.env`:** `JWT_ISSUER` is required. The API verifies every token's issuer against it, and refuses to start when it isn't set.
- **systemd units:** each service may write only to `.demo-logs/`, so a compromised service can't rewrite another service's code or venv.
- **LLM traffic:** the AI Gateway enforces request limits. With `gateway.enabled: false`, the agents instead reject chat messages longer than 4,000 characters.
