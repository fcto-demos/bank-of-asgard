# boa-agents Helm chart

Deploys the **Agencies MCP server** and the **Savings Goals agent** to a Kubernetes cluster, such as the one that runs Agent Manager, in their own namespace. Both get ClusterIP services only (no Ingress), so callers in the cluster reach them on service DNS:

| Service | In-cluster URL |
| --- | --- |
| Agencies MCP, Streamable HTTP | `http://agencies-mcp-server.boa.svc.cluster.local:8012/mcp` |
| Agencies MCP, SSE (legacy) | `http://agencies-mcp-server.boa.svc.cluster.local:8012/sse` |
| Savings agent, Agent Card | `http://savings-goals-agent.boa.svc.cluster.local:8013/.well-known/agent-card.json` |
| Savings agent, A2A JSON-RPC / HTTP+JSON | `http://savings-goals-agent.boa.svc.cluster.local:8013/` and `…/v1` |
| Savings agent, REST | `http://savings-goals-agent.boa.svc.cluster.local:8013/suggest-goal` |

The chart is `apiVersion: v2` and works with Helm 3 and Helm 4. It needs Kubernetes 1.25 or later.

## 1. Build and push the images

The cluster pulls the images from a registry, so build them for the nodes' architecture (`linux/amd64` on most clusters, even when you build on an Apple Silicon Mac). The examples use a Nexus Docker repository. Its host is the repository's Docker connector, which is often a dedicated port such as `nexus.example.com:8443`. From the repo root:

```bash
REGISTRY_HOST=nexus.example.com:8443
REGISTRY=$REGISTRY_HOST/boa
docker login $REGISTRY_HOST
docker buildx build --platform linux/amd64 -t $REGISTRY/agencies-mcp-server:1.1.0 --push agencies-mcp-server
docker buildx build --platform linux/amd64 -t $REGISTRY/savings-goals-agent:1.1.0 --push savings-goals-agent
```

The tag defaults to the chart's `appVersion` (`1.1.0`); set `<component>.image.tag` to use another one.

### Pull secret (registry without anonymous pulls)

Nexus doesn't allow anonymous pulls by default, so the nodes need credentials. Create a Docker registry Secret in the namespace. A read-only Nexus user, with only the `nx-repository-view-docker-<repo>-read` and `-browse` privileges, is enough. The password is read from a prompt so it stays out of your shell history and out of any file:

```bash
kubectl create namespace boa
read -rs NEXUS_PULL_PASSWORD
kubectl create secret docker-registry nexus-pull -n boa \
  --docker-server=$REGISTRY_HOST \
  --docker-username=<pull-user> \
  --docker-password="$NEXUS_PULL_PASSWORD"
unset NEXUS_PULL_PASSWORD
```

`--docker-server` must match the host in the image references exactly, port included, or the kubelet won't send the credentials. Then list the Secret in your `values.local.yaml` (step 2):

```yaml
imagePullSecrets:
  - name: nexus-pull
```

Both Deployments use it. If the pods show `ImagePullBackOff`, `kubectl -n boa describe pod <pod>` shows the registry's answer. A `401` means the credentials or the server name are wrong; `x509` means the nodes don't trust Nexus's certificate.

## 2. Write your values.local.yaml

[values.yaml](values.yaml) lists every setting the two services read, with its default and the env var it becomes. It's tracked in git, so it holds sample hosts only. Put your own settings in `helm/boa-agents/values.local.yaml`, which git ignores, and pass it with `-f` (step 4). It only needs the keys you change. At least set the image repositories, `idpBaseUrl` and `expectedAudience` for both services, and the Savings agent's `gateway` block:

```yaml
imagePullSecrets:            # for a registry without anonymous pulls (step 1)
  - name: nexus-pull

agenciesMcp:
  image:
    repository: nexus.example.com:8443/boa/agencies-mcp-server
  idpBaseUrl: "https://idp.example.com/t/<ORG_NAME>"
  expectedAudience: "<client ID whose tokens the MCP server accepts>"

savingsAgent:
  image:
    repository: nexus.example.com:8443/boa/savings-goals-agent
  idpBaseUrl: "https://idp.example.com/t/<ORG_NAME>"
  expectedAudience: "<SAVINGS_AGENT_CLIENT_ID>"
  gateway:
    baseUrl: "https://gateway.example.com/anthropic"
    authMode: apikey
```

**No secret ever goes in either values file**: the chart has no setting for one.

## 3. Store the Savings agent's secrets

The Savings agent loads its secrets with `envFrom` from the Secret named by `savingsAgent.secretName` (`savings-goals-agent-env`). The Agencies MCP server needs none. The keys the agent reads are listed above `secretName` in `values.yaml`. Typically that's `GATEWAY_API_KEY` (or `GATEWAY_CLIENT_ID` and `GATEWAY_CLIENT_SECRET` in oauth mode), plus `AMP_AGENT_API_KEY` with tracing.

A Kubernetes Secret is only base64-encoded, not encrypted. So by default the chart doesn't hold the secrets at all. They live in **OpenBao**, encrypted at rest, behind access policies and an audit log. The chart creates an `ExternalSecret`, and the External Secrets Operator builds the Secret from OpenBao. Agent Manager already installs both, with a `ClusterSecretStore` named `default` backed by OpenBao's KV v2 mount `secret`. OpenChoreo uses that same path for the agents it hosts.

### 3a. In OpenBao (default: `savingsAgent.externalSecret.enabled: true`)

Write the keys to `secret/boa/savings-goals-agent`. Each property there becomes an env var of the same name.

Agent Manager manages OpenBao, so you probably have no OpenBao token of your own. You don't need one: use the identity the External Secrets Operator itself uses. That's the Kubernetes-auth role `openchoreo-secret-writer-role`, bound to the `external-secrets-openbao` service account. It can read and write `secret/boa/*`. The helper below:
1. Asks Kubernetes for a 10-minute token for that service account (you need `kubectl` rights to create tokens in the `openbao` namespace).
2. Logs in to OpenBao with it, inside the OpenBao pod.
3. Runs one `bao` command, then revokes the OpenBao token.

Nothing has to be installed locally, and every credential travels on stdin, never on a command line:

```bash
# Run a bao command inside the OpenBao pod as the External Secrets Operator's role.
# Anything piped in is passed on to the command's stdin. The `echo` ends the token's line:
# kubectl prints it without a newline, and the piped input would otherwise join it.
bao_eso() {
  { kubectl create token external-secrets-openbao -n openbao --duration=10m; echo; cat; } \
  | kubectl exec -i -n openbao openbao-0 -c openbao -- sh -c '
      read -r JWT
      BAO_TOKEN=$(bao write -field=token auth/kubernetes/login role=openchoreo-secret-writer-role jwt="$JWT") || exit 1
      export BAO_TOKEN; bao "$@"; rc=$?; bao token revoke -self >/dev/null; exit $rc' sh "$@"
}
```

Store the keys. They're read from hidden prompts, so they stay out of your shell history and out of any file:

```bash
read -rs GATEWAY_API_KEY; read -rs AMP_AGENT_API_KEY
jq -cn --arg g "$GATEWAY_API_KEY" --arg a "$AMP_AGENT_API_KEY" '{GATEWAY_API_KEY: $g, AMP_AGENT_API_KEY: $a}' \
  | bao_eso kv put -mount=secret boa/savings-goals-agent -
unset GATEWAY_API_KEY AMP_AGENT_API_KEY
```

`kv put` replaces every property at the path. To add or change one key, pipe a one-key JSON object to `bao_eso kv patch -mount=secret boa/savings-goals-agent -`. OpenBao keeps the previous versions (KV v2).

Check what's stored. This prints key names only:

```bash
bao_eso kv get -mount=secret -format=json boa/savings-goals-agent </dev/null | jq '.data.data | keys'
```

After installing (step 4), check that the Secret was built:

```bash
kubectl -n boa get externalsecret savings-goals-agent-env    # STATUS SecretSynced, READY True
kubectl -n boa get secret savings-goals-agent-env -o jsonpath='{.data}' | jq 'keys'
```

`externalSecret.data` can also map single keys from entries OpenChoreo already stores; `values.yaml` has an example. ESO re-reads OpenBao every `refreshInterval` (1h by default), but running pods only pick up a change after `kubectl -n boa rollout restart deployment/savings-goals-agent`.

### 3b. By hand (`savingsAgent.externalSecret.enabled: false`)

For a cluster without OpenBao, create the Secret yourself before installing. The keys are read from hidden prompts:

```bash
kubectl create namespace boa --dry-run=client -o yaml | kubectl apply -f -
read -rs GATEWAY_API_KEY; read -rs AMP_AGENT_API_KEY
kubectl create secret generic savings-goals-agent-env -n boa \
  --from-literal=GATEWAY_API_KEY="$GATEWAY_API_KEY" \
  --from-literal=AMP_AGENT_API_KEY="$AMP_AGENT_API_KEY"
unset GATEWAY_API_KEY AMP_AGENT_API_KEY
```

To reuse the keys from your local `savings-goals-agent/.env`, use this instead. The `sed` strips surrounding quotes, which `kubectl` would otherwise keep as part of the value:

```bash
grep -E '^(GATEWAY_CLIENT_ID|GATEWAY_CLIENT_SECRET|GATEWAY_API_KEY|INBOUND_API_KEY|AMP_AGENT_API_KEY)=' savings-goals-agent/.env \
  | sed -E -e 's/^([A-Z_]+)="(.*)"[[:space:]]*$/\1=\2/' -e "s/^([A-Z_]+)='(.*)'[[:space:]]*\$/\1=\2/" \
  | kubectl create secret generic savings-goals-agent-env -n boa --from-env-file=/dev/stdin
```

To change a key, add `--dry-run=client -o yaml | kubectl apply -f -` to the `create secret` command and restart the deployment.

Either way, add `INBOUND_API_KEY` to accept an API key as well as JWTs. Add `ANTHROPIC_API_KEY` (or another provider key) only when `llmConfig` has `gateway.enabled: false`. `AMP_AGENT_API_KEY` decides which Agent Manager entry the traces land in. Reusing the key from your local `.env` puts the cluster's traces on the same entry as your local runs. Helm never sees the secrets, so they also stay out of Helm's release history, which stores the values of every release in the cluster.

## 4. Install

```bash
helm upgrade --install boa-agents helm/boa-agents -n boa --create-namespace \
  -f helm/boa-agents/values.local.yaml \
  --set-file savingsAgent.llmConfig=llm_config.yaml
```

`-f` layers your settings over the chart's `values.yaml`. `--set-file` puts the repo's `llm_config.yaml` in a ConfigMap, mounted at `/etc/config/llm_config.yaml`. Without it, the chart's default is used (Anthropic `claude-haiku-4-5` through the gateway). A change to the config restarts the pods on the next upgrade. The release notes printed after the install list the in-cluster URLs.

`helm template` and `helm install` fail early, with a clear message, when a required value is missing. This covers the IDP URL, the audience, the gateway URL, the token endpoint in oauth mode, and `secretName` when the gateway is enabled. Helm can't check that the secrets exist: if the Secret is missing, the pod stays in `CreateContainerConfigError`.

Check the rollout:

```bash
kubectl -n boa get pods -l app.kubernetes.io/instance=boa-agents
kubectl -n boa run boa-curl --rm -it --restart=Never --image=curlimages/curl -- \
  curl -s http://savings-goals-agent.boa.svc.cluster.local:8013/health
```

The MCP server returns 401 on every path without a bearer token, so its probes check the TCP port instead of an HTTP path.

## Pointing callers at the cluster

- **AI Gateway MCP proxy:** set the upstream to `http://agencies-mcp-server.boa.svc.cluster.local:8012/mcp`.
- **AI Gateway A2A proxy:** set `SAVINGS_A2A_UPSTREAM=http://savings-goals-agent.boa.svc.cluster.local:8013` in `gateway-setup/.env`. The proxy rewrites the card's URLs to its own.
- **Direct A2A calls:** set `SAVINGS_AGENT_A2A_URL=http://savings-goals-agent.boa.svc.cluster.local:8013`. The card advertises that same URL by default. Set `savingsAgent.a2aPublicUrl` if callers reach the agent through another URL.

These URLs resolve only inside the cluster. A caller outside it, such as a coordinator on a VM or a console that fetches the Agent Card from the user's browser, needs a public route.

### Public route

`<component>.httpRoute` attaches an HTTPRoute to a Gateway the cluster already has. On Agent Manager, that's the data-plane gateway, whose HTTPS listener covers `*.agents.<your domain>` with a wildcard certificate. A new hostname under it needs no new DNS record or certificate. In `values.local.yaml`:

```yaml
savingsAgent:
  httpRoute:
    enabled: true
    parentRefs:
      - name: gateway-default
        namespace: openchoreo-data-plane
        sectionName: https
    hostnames:
      - savings.agents.example.com
  a2aPublicUrl: "https://savings.agents.example.com"   # the card advertises this URL
  corsAllowOrigins:
    - https://console.example.com                     # a UI that reads the card from the browser
```

To expose the services only during demos, give each an `httpRoute` with `enabled: false` in `values.local.yaml`, install as usual, then switch the routes with a script:

```bash
./demo_scripts/public-routes.sh on           # both public
./demo_scripts/public-routes.sh off          # back to the in-cluster addresses only
./demo_scripts/public-routes.sh on mcp       # or just one: mcp | savings
./demo_scripts/public-routes.sh status
```

`demo_scripts/start-demo.sh` switches them on once the local demo is up (`--no-public-routes` skips that), and `demo_scripts/stop-demo.sh` switches them off. Both only warn if the cluster can't be reached. The script checks the current state first and does nothing when the routes are already as requested.

The script runs `helm upgrade --reuse-values` and changes only `<component>.httpRoute.enabled`, so the rest of the release, including `llmConfig`, stays as it is and no pod restarts. A later normal `helm upgrade -f values.local.yaml` puts the routes back to what that file says (off). `a2aPublicUrl` doesn't change with the route, so while the Savings route is off, the card still advertises the public URL. Callers behind the AI Gateway's agent proxy don't notice, because the proxy rewrites those URLs.

Check that the Gateway accepted it with `kubectl -n boa get httproute savings-goals-agent -o yaml` (`Accepted` and `ResolvedRefs` both `True`). Only `/health` and the Agent Card are public; every other path still needs a bearer token or the inbound API key. `corsAllowOrigins` allows `GET` only, so a browser on that origin can read the card but can't call the agent.

## Options

[values.yaml](values.yaml) lists every setting the two services read, each set to the service's own default and commented with the env var it becomes. Override any of them in `values.local.yaml`. Secrets never go in either file (see step 3); the keys are listed above `savingsAgent.secretName`.

If you're coming from a `.env` file, this is where each variable goes:

| Env var | Value |
| --- | --- |
| `IDP_BASE_URL`, `EXPECTED_AUDIENCE`, `SSL_VERIFY` | `<component>.idpBaseUrl`, `.expectedAudience`, `.sslVerify` |
| `SKIP_TOKEN_VALIDATION` | `savingsAgent.skipTokenValidation` |
| `FORWARDED_AUTH_HEADER` | `savingsAgent.forwardedAuthHeader` |
| `INBOUND_API_KEY_HEADER` | `savingsAgent.inboundApiKeyHeader` |
| `A2A_PUBLIC_URL` | `savingsAgent.a2aPublicUrl` (empty = in-cluster URL) |
| `CORS_ALLOW_ORIGINS` | `savingsAgent.corsAllowOrigins` (a list; empty = no CORS headers) |
| `LLM_CONFIG_PATH` | set by the chart; the content is `savingsAgent.llmConfig` |
| `GATEWAY_BASE_URL`, `GATEWAY_AUTH_MODE`, `GATEWAY_TOKEN_ENDPOINT`, `GATEWAY_API_KEY_HEADER` | `savingsAgent.gateway.baseUrl`, `.authMode`, `.tokenEndpoint`, `.apiKeyHeader` |
| `DEMO_VERSION`, `DEMO_MAX_ITERATIONS` | `savingsAgent.demo.version`, `.maxIterations` |
| `AMP_OTEL_ENDPOINT`, `AMP_TRACE_CONTENT`, `AMP_AGENT_VERSION`, `AMP_DEBUG` | `savingsAgent.amp.otelEndpoint`, `.traceContent`, `.agentVersion` (empty = image tag), `.debug` |
| `OTEL_EXPORTER_OTLP_CERTIFICATE` | `savingsAgent.amp.caBundle.configMap` / `.key` (a ConfigMap holding the bundle) |
| `BIND_HOST` | set by the chart (`0.0.0.0`) |
| `GATEWAY_CLIENT_ID`, `GATEWAY_CLIENT_SECRET`, `GATEWAY_API_KEY`, `INBOUND_API_KEY`, `AMP_AGENT_API_KEY`, provider API keys | OpenBao, or a Secret you create by hand (`savingsAgent.secretName`, step 3) |

The variables the chart sets take precedence over the same keys in the Secret. `<component>.env` takes anything else (for example `HTTPS_PROXY`) and overrides the chart. The `AMP_*` and `OTEL_*` variables are only set when `savingsAgent.amp.enabled` is true. The chart sets `GATEWAY_TOKEN_ENDPOINT` in oauth mode only, and `GATEWAY_API_KEY_HEADER` in apikey mode only.

Other options: `namePrefix` (prepended to resource and service names), `<component>.enabled`, `<component>.httpRoute` (public route, see above), `networkPolicy.enabled` (only `networkPolicy.ingressFrom` peers may reach the services; by default, this namespace and the OpenChoreo / Agent Manager gateway pods), and `extraVolumes` / `extraVolumeMounts`.

The default `amp.otelEndpoint` is the AMP gateway runtime of a standard install (`api-platform-default-default-gw-gateway-gateway-runtime.openchoreo-data-plane:22893/otel`). The OpenTelemetry collector itself only accepts traffic from that gateway. If your install uses another name, find it with `kubectl get svc -n openchoreo-data-plane | grep gateway-runtime`.

Pods run as UID 10001 with a read-only root filesystem, all capabilities dropped and no service-account token. `/tmp` and the Savings agent's audit-trail directory are size-limited `emptyDir` volumes. Keep the MCP server at one replica: MCP sessions live in process memory.

Both services need egress to the IDP (the JWKS fetch). The Savings agent also needs egress to the LLM gateway. A namespace that OpenChoreo doesn't manage has no default-deny policy. If your cluster adds one, allow those destinations, or set `savingsAgent.skipTokenValidation: true` when only a validating gateway can reach the agent.

## Uninstall

```bash
helm uninstall boa-agents -n boa      # also removes the ExternalSecret and the Secret it built
kubectl delete secret nexus-pull -n boa   # created by hand, so Helm leaves it (and savings-goals-agent-env, if made by hand)
```
