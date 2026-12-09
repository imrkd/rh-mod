// Claude Code `--output-format stream-json --verbose` events -> LifecycleEvents and Usage.
// - tokens and cost from the final `result` event (`usage`, `total_cost_usd`); without a result
//   event, tokens are summed over assistant messages (last usage seen per message id);
// - round trips = distinct assistant message ids that carried usage (one message streams as
//   several events, one per content block);
// - tool calls = `tool_use` blocks in assistant messages, each id once;
// - hook events = `system` events with subtype `hook_started` / `hook_response` (`--include-hook-events`).
import { isRecord } from '../acp/protocol.js';

type Usage = {
  roundTrips: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
};

type Outcome = { kind: 'completed' } | { kind: 'failed'; reason: string };
type LifecycleEvent =
  | { type: 'started'; sessionRef: string }
  | { type: 'turn_started' }
  | { type: 'tool_call'; name: string; builtin: boolean }
  | { type: 'turn_ended'; usage: Usage }
  | { type: 'ended'; outcome: Outcome; final?: { turns?: number; costUsd?: number } };

type Raw = Record<string, unknown>;

interface HookSeen {
  event: string;
  name: string;
  phase: 'started' | 'response';
  output?: string;
  exitCode?: number;
}

interface ToolResultSeen {
  callId: string;
  isError: boolean;
  text: string;
}

function usageFromResult(result: Raw, roundTrips: number): Usage {
  const u = isRecord(result['usage']) ? result['usage'] : {};
  const usage: Usage = { roundTrips };
  setNum(usage, 'inputTokens', u['input_tokens']);
  setNum(usage, 'outputTokens', u['output_tokens']);
  setNum(usage, 'cacheReadTokens', u['cache_read_input_tokens']);
  setNum(usage, 'cacheWriteTokens', u['cache_creation_input_tokens']);
  setNum(usage, 'costUsd', result['total_cost_usd']);
  return usage;
}

function setNum(target: Usage, key: keyof Usage, v: unknown): void {
  if (typeof v === 'number' && Number.isFinite(v)) target[key] = v;
}

export class StreamMapper {
  sessionId: string | undefined;
  /** The `init` event, untouched (tools, mcp_servers, model). */
  init: Raw | undefined;
  result: Raw | undefined;
  readonly hooks: HookSeen[] = [];
  readonly toolResults: ToolResultSeen[] = [];
  readonly assistantText: string[] = [];
  private readonly messageUsage = new Map<string, Raw>();
  private readonly toolIds = new Set<string>();
  private ended = false;

  /** One line of the stream. Lines that are not JSON objects are ignored. */
  feedLine(line: string): LifecycleEvent[] {
    const trimmed = line.trim();
    if (!trimmed) return [];
    let ev: unknown;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      return [];
    }
    return isRecord(ev) ? this.feed(ev) : [];
  }

  feed(ev: Raw): LifecycleEvent[] {
    const out: LifecycleEvent[] = [];
    const type = ev['type'];
    if (type === 'system') {
      const subtype = ev['subtype'];
      if (subtype === 'init' && !this.init) {
        this.init = ev;
        if (typeof ev['session_id'] === 'string') this.sessionId = ev['session_id'];
        out.push({ type: 'started', sessionRef: this.sessionId ?? '' }, { type: 'turn_started' });
      } else if (subtype === 'hook_started' || subtype === 'hook_response') {
        const seen: HookSeen = {
          event: String(ev['hook_event'] ?? '?'),
          name: String(ev['hook_name'] ?? ''),
          phase: subtype === 'hook_started' ? 'started' : 'response',
        };
        if (typeof ev['output'] === 'string') seen.output = ev['output'];
        if (typeof ev['exit_code'] === 'number') seen.exitCode = ev['exit_code'];
        this.hooks.push(seen);
      }
    } else if (type === 'assistant' && isRecord(ev['message'])) {
      const msg = ev['message'];
      const id = typeof msg['id'] === 'string' ? msg['id'] : undefined;
      if (id && isRecord(msg['usage'])) this.messageUsage.set(id, msg['usage']);
      for (const block of Array.isArray(msg['content']) ? msg['content'] : []) {
        if (!isRecord(block)) continue;
        if (block['type'] === 'tool_use' && typeof block['id'] === 'string' && typeof block['name'] === 'string') {
          if (this.toolIds.has(block['id'])) continue;
          this.toolIds.add(block['id']);
          out.push({ type: 'tool_call', name: block['name'], builtin: !block['name'].startsWith('mcp__') });
        } else if (block['type'] === 'text' && typeof block['text'] === 'string') {
          this.assistantText.push(block['text']);
        }
      }
    } else if (type === 'user' && isRecord(ev['message'])) {
      const content = ev['message']['content'];
      for (const block of Array.isArray(content) ? content : []) {
        if (isRecord(block) && block['type'] === 'tool_result' && typeof block['tool_use_id'] === 'string') {
          this.toolResults.push({
            callId: block['tool_use_id'],
            isError: block['is_error'] === true,
            text: textOf(block['content']),
          });
        }
      }
    } else if (type === 'result') {
      this.result = ev;
      if (!this.sessionId && typeof ev['session_id'] === 'string') this.sessionId = ev['session_id'];
      out.push({ type: 'turn_ended', usage: this.usage() });
      out.push({ type: 'ended', outcome: outcomeOf(ev), final: finalOf(ev) });
      this.ended = true;
    }
    return out;
  }

  /** The process exited. Emits `ended` if the stream did not. */
  finish(exitCode: number | null, signal: string | null, stopped?: Outcome): LifecycleEvent[] {
    if (this.ended) return [];
    this.ended = true;
    const out: LifecycleEvent[] = [];
    if (this.init) out.push({ type: 'turn_ended', usage: this.usage() });
    const outcome: Outcome =
      stopped ?? { kind: 'failed', reason: `Claude Code exited without a result (${signal ?? `exit ${exitCode}`})` };
    out.push({ type: 'ended', outcome });
    return out;
  }

  get roundTrips(): number {
    return this.messageUsage.size;
  }

  usage(): Usage {
    if (this.result) return usageFromResult(this.result, this.roundTrips);
    const usage: Usage = { roundTrips: this.roundTrips };
    let input = 0, output = 0, read = 0, write = 0;
    for (const u of this.messageUsage.values()) {
      input += num(u['input_tokens']);
      output += num(u['output_tokens']);
      read += num(u['cache_read_input_tokens']);
      write += num(u['cache_creation_input_tokens']);
    }
    if (this.messageUsage.size) {
      usage.inputTokens = input;
      usage.outputTokens = output;
      usage.cacheReadTokens = read;
      usage.cacheWriteTokens = write;
    }
    return usage;
  }
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** The result record's own turn count and total cost, each only when it is a number there (a subscription run may carry no cost). */
function finalOf(result: Raw): { turns?: number; costUsd?: number } {
  const turns = result['num_turns'], cost = result['total_cost_usd'];
  return { ...(typeof turns === 'number' ? { turns } : {}), ...(typeof cost === 'number' ? { costUsd: cost } : {}) };
}

function outcomeOf(result: Raw): Outcome {
  if (result['subtype'] === 'success' && result['is_error'] !== true) return { kind: 'completed' };
  const limit = result['subtype'] === 'error_max_turns' ? 'turn_limit' :
    result['subtype'] === 'error_max_budget_usd' ? 'cost_limit' : undefined;
  if (limit) return { kind: 'failed', reason: limit };
  const detail = typeof result['result'] === 'string' && result['result'] ? `: ${result['result'].slice(0, 200)}` : '';
  return { kind: 'failed', reason: `${String(result['subtype'] ?? 'error')}${detail}` };
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (isRecord(b) && typeof b['text'] === 'string' ? b['text'] : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}
