type HarnessLogin = { kind: 'subscription' | 'api_key' | 'third_party' | 'none' };

/**
 * The sign-in `claude auth status` reports (its JSON's `authMethod`), or undefined when the output does
 * not establish one. `claude.ai` is a subscription sign-in and `api_key` / `api_key_helper` a key;
 * `oauth_token` is left unestablished, since a token alone does not show what it is billed to.
 */
export function claudeCodeLogin(statusOutput: string | undefined): HarnessLogin | undefined {
  if (statusOutput === undefined) return undefined;
  let method: unknown;
  try { method = (JSON.parse(statusOutput) as { authMethod?: unknown } | null)?.authMethod; } catch { return undefined; }
  switch (method) {
    case 'claude.ai': return { kind: 'subscription' };
    case 'api_key': case 'api_key_helper': return { kind: 'api_key' };
    case 'third_party': return { kind: 'third_party' };
    case 'none': return { kind: 'none' };
    default: return undefined;
  }
}
