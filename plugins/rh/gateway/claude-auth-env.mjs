const alternateAuth = [
  /^ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL|CUSTOM_HEADERS|UNIX_SOCKET)/i,
  /^CLAUDE_CODE_(?:USE_|OAUTH_|GATEWAY_|API_KEY_FILE|HOST_AUTH|SESSION_ACCESS_TOKEN|SESSION_IDENTITY_TOKEN|SESSIONS_OAUTH_TOKEN|WEBSOCKET_AUTH|ORGANIZATION_UUID|REMOTE)/i,
  /^(CLAUDE_BG_AUTH_SNAPSHOT_PATH|CCR_OAUTH_TOKEN_FILE)$/i,
];

export const hasAlternateClaudeAuth = env => Object.keys(env || {}).some(key =>
  alternateAuth.some(pattern => pattern.test(key)) && Boolean(env[key]));
