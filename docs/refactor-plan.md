# Refactoring plan: shared code and shorter files

Status: planned, not started. Written 2026-12-02.

## Why

The standalone Python services each carry their own copy of the same helpers. One fix (the JWKS refetch cooldown, December 2026) had to be made in four places. Several files have also grown long enough to be hard to read and review.

The goals:
- One implementation of each shared concern, used by every service.
- No service file over about 500 lines.
- No change in behaviour: every service, demo act and deployment works as before.

## What's duplicated today

| Concern | Copies |
| --- | --- |
| JWKS cache and JWT verification | `agencies-mcp-server/server.py`, `savings-goals-agent/server.py`, `tax-agent/server.py` (module-level `_fetch_jwks` / `_verify_token`); `transactions-api/app/dependencies.py` (`JWKSClient`, different claim checks: issuer and scopes, no audience) |
| Bearer-auth middleware | agencies (pure ASGI, needed for SSE), savings and tax (`BaseHTTPMiddleware`) |
| Token claims logging and audit of incoming tokens | `_token_claims` / `_audit_incoming_token` in savings and tax |
| Token audit trail | `audit_log.py` in savings and tax (identical, 170 lines) and `transactions-agent/app/audit_log.py` (181 lines, about 40 lines differ) |
| LLM gateway auth | `gateway.py` in savings (138 lines) and tax (133 lines, differs slightly), and `transactions-agent/app/gateway.py` (317 lines, a superset) |
| Gateway-aware Anthropic client | `GatewayChatAnthropic` in savings, tax and `transactions-agent/langchain-agent/service.py` |
| LLM config loading | `_load_llm_config` in savings, tax and all three agent `service.py` files |
| Caller trace context | `_caller_trace_context` in savings and tax |

The three agent flavours already share `transactions-agent/app/` through `PYTHONPATH`, so they're out of scope for the packaging change but in scope as users of the shared code.

## Longest files

| File | Lines |
| --- | --- |
| `transactions-agent/langchain-agent/service.py` | 1583 |
| `gateway-setup/provision.py` | 1147 |
| `savings-goals-agent/server.py` | 707 |
| `transactions-agent/strands-agent/service.py` | 649 |
| `transactions-agent/autogen-agent/service.py` | 522 |
| `tax-agent/server.py` | 515 |
| `transactions-agent/langchain-agent/tax_followup.py` | 497 |

## Decisions to make first

1. **Packaging.** Recommended: a local pip package, `libs/boa-common/` (package `boa_common`, with a `pyproject.toml`). Native venvs install it with `pip install -e libs/boa-common`. Each standalone Dockerfile builds from the repo root (`docker build -f <service>/Dockerfile .`) and installs the package. The alternative is a plain shared folder on `PYTHONPATH`, like `transactions-agent/app/`: simpler, but the dependency is implicit and a service breaks silently when `PYTHONPATH` is wrong.
2. **The deprecated Python `tax-agent/`.** The demo uses the Ballerina `durable-tax-agent/`, and the README marks `tax-agent/` as deprecated. Delete it before the refactor rather than migrating it.
3. **`transactions-agent/app/`.** Either it imports from `boa_common` (one implementation everywhere), or it keeps its own copies for now. Recommended: import from `boa_common`, since `app/gateway.py` is the most complete version and is a good starting point for the shared one.

## Phases

Each phase ends with the checks under [Verification](#verification), and is committed on its own.

### Phase 1: the shared package and JWT validation

1. Create `libs/boa-common/` with `boa_common/jwt_auth.py`: one JWKS key-set class with the TTL cache, the 60-second refetch cooldown for unknown key IDs, "keep the cached keys if a refresh fails" and verification by `kid`. Start from the December 2026 code in `agencies-mcp-server/server.py` (`_fetch_jwks`, `_verify_token`). Claim checks stay in each service, or become parameters: audience for agencies and savings; issuer and scopes for `transactions-api`.
2. Add unit tests against a local fake JWKS endpoint:
   - a valid token;
   - a forged signature under a known `kid` (rejected, no refetch);
   - an unknown `kid` (one refetch, then none for 60 s);
   - a failed refresh (cached keys kept);
   - an IdP down with nothing cached (no retry storm);
   - TTL expiry.
3. Switch `agencies-mcp-server`, `savings-goals-agent` and `transactions-api` to it.
4. Packaging changes:
   - Each Dockerfile builds from the repo root.
   - The `docker-compose.yml` build contexts.
   - The image build commands in `helm/boa-agents/README.md`.
   - `start-demo.sh` / `restart.sh` venv setup and `validate.sh`.
   - The CI workflows: `pip-audit -r requirements.txt` with a local path requirement, and ruff coverage of the new package.
   - Dependabot's docker directories (unchanged if the Dockerfiles stay where they are).

### Phase 2: audit log, gateway auth and the LLM client

1. Move `audit_log.py` into `boa_common`. Reconcile the 40-line difference with `transactions-agent/app/audit_log.py`.
2. Move the gateway auth classes (`GatewayTokenManager`, `GatewayBearerAuth`, `GatewayApiKeyAuth`). Start from `transactions-agent/app/gateway.py`, the superset.
3. Move `GatewayChatAnthropic` and `_load_llm_config`. Check each service's provider list against `README.md` ("LLM providers": openai, gemini, anthropic, bedrock, mistral).
4. Remove the per-service copies.

### Phase 3: middleware and tracing helpers

1. One bearer-auth middleware in pure ASGI form (the agencies version), since `BaseHTTPMiddleware` breaks SSE. It takes the public paths, the optional inbound API key, `SKIP_TOKEN_VALIDATION` and the forwarded-auth header as settings.
2. Move `_token_claims`, the incoming-token audit, and `_caller_trace_context`.

### Phase 4: split the long files

1. `transactions-agent/langchain-agent/service.py` (1583 lines): split into routes, agent assembly, tool wiring, error replies and per-turn security (tool integrity and gateway interventions).
2. `gateway-setup/provision.py` (1147 lines): one module per gateway (LLM, MCP, A2A), plus the shared platform-API calls and settings.
3. `savings-goals-agent/server.py`: once phases 1–3 remove the auth and LLM code, split prompts and the v2 "rogue" logic from the routes.
4. The strands and autogen `service.py` files: same split as langchain, where it applies.

## Verification

For every phase:
- `ruff` (config `transactions-agent/ruff.toml`) and `mypy` on every changed file and on `libs/boa-common`. No new errors.
- `npm run lint` and `npm run type-check` in `app/` if any front-end file changed.
- The pip-audit and npm audit runs from `CLAUDE.md`.
- `./demo_scripts/start-demo.sh langchain`, then a chat that uses transactions, agencies (MCP) and savings (A2A).
- Both MCP demo acts: `restart.sh mcp-poisoned` (rug-pull blocked by the checksum) and `restart.sh mcp-poisoned-result` (result withheld by the gateway's Jev screening).
- With `--amp`: traces still reach Agent Manager.
- Cluster: rebuild both images, `helm upgrade` with `values.local.yaml`, then `public-routes.sh on`, check a 401 without a token and a 200 on the card, then `off`.
- The GitHub workflows pass on the PR.

## Risks

- **Build contexts.** Moving to repo-root build contexts sends the whole repo to Docker unless each image has a `.dockerignore` at the root (or a per-Dockerfile `<Dockerfile>.dockerignore`). Check image sizes, and that no `.env` file ends up in an image.
- **Instrumentation.** `amp-instrument` and the pinned Traceloop instrumentors are installed per service. The shared package must not import an instrumented library the service doesn't pin.
- **The two Helm images.** These deploy independently of the local demo, so their redeploy is part of the phase that changes them.
