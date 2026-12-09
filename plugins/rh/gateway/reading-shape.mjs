// Structured fields shared by every usage reading, whichever harness reported it.
// A consumer groups and draws from these and never parses `period` or `allowance`.
//
// window         The kind of window:
//                  session  a rolling window shorter than a day
//                  weekly   seven days
//                  monthly  a calendar or billing month
//                  resets   a remaining count of allowance resets
//                  other    a length or name the source reports that is none of these
// windowMinutes  The window's length, when the source reports it or the kind fixes it
//                (weekly is 10080). Omitted for monthly, resets, and unknown lengths.
// model          {id?, name?} when the window covers one model or model family. `id` is
//                the source's identifier and `name` its display name; each is present
//                only when the source gives it. Omitted for an all-models window.
// scope          A short label when the window is limited to something that is not a
//                model, such as a surface or a named limit. Omitted otherwise.
// usedPercent    0-100 on every percentage reading. A reading the source reported as
//                remaining also keeps `remainingPercent`.
//
// Each sample, one per source and harness or account, carries one of these statuses:
//   ok                 the source answered and its readings are current
//   none               the source answered and offered no usage data
//   failed             the source could not be read, and there is nothing to show
//   last-known         the refresh failed or reported no figures; readings are the last successful sample
//   signed out         the harness or account is installed but signed out (sample also carries `error`)
//   console-signed-out OpenCode has local providers or auth, but this folder is not signed in to OpenCode Console
export const fiveHours = {window:'session', windowMinutes:300};
export const sevenDays = {window:'weekly', windowMinutes:10080};

export function timedWindow(minutes) {
  const window = minutes < 1440 ? 'session' : minutes === 10080 ? 'weekly'
    : minutes >= 40320 && minutes <= 44640 ? 'monthly' : 'other';
  return {window, windowMinutes:minutes};
}
