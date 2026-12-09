// Headline tokens count fresh input plus output, excluding repeated prompt-cache
// reads so multi-call turns stay comparable across harnesses and with Claude
// Code's native agent row. Cache reads remain tracked separately in `cached`.
// An unsplit legacy input already includes cache reads, so never count a second
// cached figure for it.
export const emptyUsage = () => ({
  input:null, cached:null, output:null, tokens:null,
  turns:0, reported:0, running:0, partial:false, unsplitInput:false, activeMs:0,
});
export const tokenFields = ['input', 'output', 'cached'];
export const countTurn = (turn, running) => Boolean(turn.started || turn.usage || running);

export function addTurnUsage(counts, usage, running = false, activeMs = 0) {
  counts.turns++;
  counts.running += Number(running);
  counts.activeMs += activeMs;
  const unsplit = !Number.isFinite(usage?.input) && Number.isFinite(usage?.inputTotal);
  const input = unsplit ? usage.inputTotal : usage?.input;
  const output = usage?.output;
  const cached = unsplit ? undefined : usage?.cached;
  counts.unsplitInput ||= unsplit;
  counts.partial ||= !Number.isFinite(input) || !Number.isFinite(output);
  if (Number.isFinite(cached)) counts.cached = (counts.cached ?? 0) + cached;
  if (!Number.isFinite(input) && !Number.isFinite(output)) return;
  counts.reported++;
  for (const [key, value] of [['input', input], ['output', output]]) {
    if (!Number.isFinite(value)) continue;
    counts[key] = (counts[key] ?? 0) + value;
    counts.tokens = (counts.tokens ?? 0) + value;
  }
}
