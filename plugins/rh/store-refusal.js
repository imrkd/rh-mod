// This startup refusal proves the gateway never got as far as dispatching an assignment.
const prefix = 'Quit Claude Code and move aside the incompatible rh-mod database at ';
export const storeRefusal = file => prefix + JSON.stringify(file) +
  ' to start fresh without its agent history, saved Claude account links, or standing approvals.';
export const isStoreRefusal = message => String(message).startsWith(prefix);
