import { canonicalHarnessName, harnessDisplayName } from './models.js';

export const signInCommands = {
  Codex: 'codex login',
  OpenCode: 'opencode auth login',
  agy: 'agy acp --login',
  Claude: 'claude auth login',
};

export function signInCommand(harness) {
  const canonical = harness === 'Claude Code' ? 'Claude' : canonicalHarnessName(String(harness || '').trim());
  return signInCommands[canonical] || '';
}

export function signedOutMessage(label, { savedClaude = false } = {}) {
  if (savedClaude) return label + ' is signed out; sign in on the Harnesses tab and try again.';
  const canonical = label === 'Claude Code' ? 'Claude' : canonicalHarnessName(String(label || '').trim());
  const command = signInCommands[canonical];
  const display = harnessDisplayName(canonical);
  return command
    ? display + ' is signed out; sign in with ' + command + ' and try again.'
    : display + ' is signed out; sign in and try again.';
}

export function signedOutNote(entry) {
  if (entry?.profileId || entry?.id) return 'Signed out · open account to sign in';
  const command = signInCommand(entry?.harness || entry?.name);
  return command ? 'Signed out · run ' + command : 'Signed out';
}

const networkFailurePattern =
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|fetch failed|network error|timed out|socket hang up|service unavailable|temporarily unavailable|bad gateway|gateway timeout|502|503|504)\b/i;

const explicitSignedOutPattern =
  /\b(?:not signed in|not logged in|signed out|logged out|run (?:codex login|agy acp --login|opencode auth login|claude auth login))\b/i;

const authFailurePattern =
  /\b(?:login required|sign[- ]in required|authentication required|unauthenticated|missing credentials|no credentials|no active login|session expired|please (?:log ?in|sign ?in))\b/i;

export function isSignedOutText(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  if (explicitSignedOutPattern.test(text)) return true;
  if (networkFailurePattern.test(text)) return false;
  return authFailurePattern.test(text);
}
