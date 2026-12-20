import ballerinax/ai.anthropic;

// The model is reached through the WSO2 AI Gateway's Anthropic-compatible LLM proxy
// (boa-llm-v1), never Anthropic directly. With an API key, the provider sends it in `x-api-key`,
// the header the proxy's api-key-auth policy checks. In identity mode it sends this agent's own
// access token as a bearer token, which it gets, and gets again before it expires, from the
// loopback endpoint in llm_token.bal. Either way the gateway then swaps in its own upstream
// Anthropic key. The provider posts to `<serviceUrl>/messages`, hence the `/v1` suffix.
final anthropic:ANTHROPIC_MODEL_NAMES gatewayModel = check llmModel.ensureType();

final anthropic:AuthConfig gatewayCredential = gatewayAuth == GATEWAY_AUTH_IDENTITY
    ? {
        federationRuleId: LOOPBACK_FEDERATION_RULE,
        organizationId: LOOPBACK_ORGANIZATION,
        identityToken: llmTokenSecret,
        tokenUrl: llmTokenUrl()
    }
    // A placeholder when unset, so a missing key is reported by init() with its name.
    : gatewayApiKey.trim() == "" ? "unset" : gatewayApiKey;

final anthropic:ModelProvider taxAgentModel = check new (gatewayCredential, gatewayModel,
    serviceUrl = string `${gatewayBaseUrl}/v1`);
