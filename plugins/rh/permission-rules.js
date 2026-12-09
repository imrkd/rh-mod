// Canonical permission rule formatting shared by gateway and hooks.
// No Node builtins so hook modules can import this in Claude Code's sandbox.

const bashRule = /^Bash\((.+):\*\)$/;
const webFetchRule = /^WebFetch\(domain:([^)]+)\)$/;

export function alwaysAllowLabel(rule) {
  if (typeof rule !== 'string' || !rule.trim()) return null;
  const bash = bashRule.exec(rule);
  if (bash) return 'Always allow `' + bash[1] + '` commands in this project';
  if (rule === 'Edit') return 'Always allow edits in this project';
  const fetch = webFetchRule.exec(rule);
  if (fetch) return 'Always allow fetching `' + fetch[1] + '` in this project';
  return 'Always allow `' + rule + '` in this project';
}

export function ruleSummary(rule) {
  if (typeof rule !== 'string' || !rule.trim()) return 'standing rule';
  if (rule === 'Edit') return 'Project edits';
  return rule;
}
