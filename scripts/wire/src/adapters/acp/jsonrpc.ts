// JSON-RPC 2.0 over newline-delimited UTF-8, the Agent Client Protocol's stdio transport. Both sides
// send requests, responses and notifications. Oversized frames are reported separately from
// malformed JSON-RPC, and do not close the connection.
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

export type RpcId = number | string;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const MESSAGE_TOO_LARGE = -32001;
/** A line may be at most this long unless the caller says otherwise (8 MiB). */
export const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;
export const OVERSIZED_PREFIX_BYTES = 4096;

export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = 'RpcError';
  }
}

export type OversizedLine = { bytes: number; prefix: string };
const blockBytes = 65536;

/** Discard bytes beyond the prefix until the next newline (or EOF). */
export class LineFramer {
  private blocks: Buffer[] = [];
  private prefix: Buffer | undefined;
  private size = 0;

  constructor(private readonly max: number, private readonly onLine: (line: string) => void,
    private readonly onOversized: (line: OversizedLine) => void) {}

  get bufferedBytes(): number { return this.prefix?.length ?? Math.min(this.max, this.blocks.length * blockBytes); }

  push(chunk: Buffer): void {
    let at = 0;
    while (at < chunk.length) {
      const newline = chunk.indexOf(0x0a, at);
      const part = chunk.subarray(at, newline < 0 ? chunk.length : newline);
      const size = this.size + part.length;
      if (!this.prefix && size > this.max) {
        // Copy it, rather than retaining a view of an arbitrarily large input chunk.
        const prefix = Buffer.alloc(Math.min(OVERSIZED_PREFIX_BYTES, size));
        this.blocks[0]?.copy(prefix, 0, 0, Math.min(this.size, prefix.length));
        if (this.size < prefix.length) part.copy(prefix, this.size, 0, prefix.length - this.size);
        this.blocks = [];
        this.prefix = prefix;
      } else if (!this.prefix) {
        if (newline >= 0 && this.size === 0) {
          this.line(part.toString('utf8'));
          at = newline + 1;
          continue;
        }
        for (let from = 0; from < part.length;) {
          const offset = this.size + from;
          const index = Math.floor(offset / blockBytes);
          const block = this.blocks[index] ??= Buffer.allocUnsafe(Math.min(blockBytes, this.max - index * blockBytes));
          from += part.copy(block, offset % blockBytes, from);
        }
      }
      this.size = size;
      if (newline < 0) return;
      this.end();
      at = newline + 1;
    }
  }

  end(): void {
    if (!this.size) return;
    const bytes = this.size, prefix = this.prefix, blocks = this.blocks;
    this.blocks = [];
    this.prefix = undefined;
    this.size = 0;
    if (prefix) this.onOversized({ bytes, prefix: prefix.toString('utf8') });
    else {
      const decoder = new StringDecoder('utf8');
      let text = '';
      for (const [i, block] of blocks.entries())
        text += decoder.write(block.subarray(0, Math.min(blockBytes, bytes - i * blockBytes)));
      this.line(text + decoder.end());
    }
  }

  private line(text: string): void {
    if (text.trim() !== '') this.onLine(text.replace(/\r$/, ''));
  }
}

export type LineFrame = { line: string } | OversizedLine;

/** The native JSON streams use the same limit, with at most one input chunk queued while awaiting a consumer. */
export async function* lineFrames(input: Readable, max = DEFAULT_MAX_LINE_BYTES): AsyncGenerator<LineFrame> {
  const frames: LineFrame[] = [];
  const framer = new LineFramer(max, line => frames.push({ line }), oversized => frames.push(oversized));
  for await (const chunk of input.iterator({ destroyOnReturn: false })) {
    framer.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    yield* frames;
    frames.length = 0;
  }
  framer.end();
  yield* frames;
}

// Read only complete scalars and the beginnings of containers. A large string has no
// value here. Respect nesting and JSON escapes so payload text cannot impersonate an ID
// or a method. The input is bounded by the framer, and deeper metadata is not needed.
export function jsonPrefix(prefix: string): Record<string, unknown> {
  let at = 0;
  const token = /\s*(?:"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|[{}\[\]:,]|(?:null|true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=[\s,}\]]))/y;
  const next = () => {
    token.lastIndex = at;
    const result = token.exec(prefix)?.[0];
    if (result !== undefined) at += result.length;
    return result?.trimStart();
  };
  function value(t: string | undefined, depth: number): { data?: unknown; complete: boolean } {
    if (depth >= 24 || !t) return { complete: false };
    if (t === '{' || t === '[') {
      const object = t === '{' ? Object.create(null) as Record<string, unknown> : null;
      const array: unknown[] = [];
      const close = object ? '}' : ']';
      let part = next();
      while (part !== close) {
        let key: string | undefined;
        if (object) {
          if (!part?.startsWith('"') || next() !== ':') break;
          key = JSON.parse(part);
          part = next();
        }
        const member = value(part, depth + 1);
        if (key !== undefined) object![key] = member.data;
        else if (member.data !== undefined) array.push(member.data);
        if (!member.complete) break;
        part = next();
        if (part !== ',') break;
        part = next();
      }
      return { data: object ?? array, complete: part === close };
    }
    if (/[,:}\]]/.test(t[0]!)) return { complete: false };
    return { data: JSON.parse(t), complete: true };
  }
  const data = value(next(), 0).data;
  return isRecord(data) ? data : Object.create(null);
}

export const displayedBytes = (bytes: number): string => bytes.toLocaleString('en-US') + ' bytes';

export class OversizedReply extends RpcError {
  constructor(readonly method: string, readonly bytes: number) {
    super(MESSAGE_TOO_LARGE, `The agent’s ${method} reply was too large to read (${displayedBytes(bytes)}).`);
  }
}

export interface OversizedMessage {
  kind: 'notification' | 'reply' | 'request' | 'unclassified';
  method?: string;
  params?: unknown;
  bytes: number;
  reason: string;
}

export interface IncomingRequest {
  id: RpcId;
  method: string;
  params: unknown;
}
export interface IncomingNotification {
  method: string;
  params: unknown;
}

/** What a reply carried, handed to a request's `onReply` hook. */
export type Reply = { result: unknown } | { error: RpcError };

type Pending = { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void; onReply?: (r: Reply) => void };
type Inbound = { request: IncomingRequest } | { notification: IncomingNotification } | { oversized: OversizedMessage };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Every inbound message is applied in arrival order, synchronously, before the next line is looked
 * at: a reply runs its request's `onReply` hook at dispatch (the promise settles after), and a request
 * or notification that arrives before both handlers are attached is kept, in order, and handed over
 * when they are.
 */
export class JsonRpcConnection {
  private requestHandler: ((req: IncomingRequest) => void) | undefined;
  private notificationHandler: ((n: IncomingNotification) => void) | undefined;
  private oversizedHandler: ((n: OversizedMessage) => void) | undefined;
  private readonly backlog: Inbound[] = [];
  /** Called once, with the reason, when the connection closes for any cause. */
  onClose: (reason: string) => void = () => {};
  closeReason: string | undefined;
  private nextId = 1;
  private readonly pending = new Map<RpcId, Pending>();
  private readonly bare: boolean;

  /**
   * `bare`: messages without the `jsonrpc` member, both ways (Codex's app server speaks this way);
   * a received `jsonrpc` member is then neither required nor refused. Default: JSON-RPC 2.0 as written.
   */
  constructor(input: Readable, private readonly output: Writable, opts: { maxLineBytes?: number; bare?: boolean; onEnd?: () => void } = {}) {
    this.bare = opts.bare === true;
    const framer = new LineFramer(opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
      line => this.receive(line), oversized => this.receiveOversized(oversized));
    input.on('data', (d: Buffer | string) => {
      if (!this.closed) framer.push(typeof d === 'string' ? Buffer.from(d) : d);
    });
    input.on('end', () => {
      if (!this.closed) framer.end();
      if (opts.onEnd) opts.onEnd();
      else this.close('the agent closed its output');
    });
    input.on('error', (e) => this.close(`reading from the agent failed: ${e.message}`));
    // A write to an agent that has exited must not crash the gateway.
    output.on('error', (e) => this.close(`writing to the agent failed: ${e.message}`));
  }

  set onRequest(f: (req: IncomingRequest) => void) {
    this.requestHandler = f;
    this.drain();
  }

  set onNotification(f: (n: IncomingNotification) => void) {
    this.notificationHandler = f;
    this.drain();
  }

  /** Attaches both handlers and hands over, in order, what arrived before. */
  attach(h: { onRequest: (req: IncomingRequest) => void; onNotification: (n: IncomingNotification) => void;
    onOversized?: (message: OversizedMessage) => void }): void {
    this.requestHandler = h.onRequest;
    this.notificationHandler = h.onNotification;
    this.oversizedHandler = h.onOversized;
    this.drain();
  }

  private drain(): void {
    if (!this.requestHandler || !this.notificationHandler) return;
    for (const m of this.backlog.splice(0)) this.dispatch(m);
  }

  private dispatch(m: Inbound): void {
    if (!this.requestHandler || !this.notificationHandler || this.backlog.length) {
      this.backlog.push(m);
      return;
    }
    if ('request' in m) this.requestHandler(m.request);
    else if ('notification' in m) this.notificationHandler(m.notification);
    else this.oversizedHandler?.(m.oversized);
  }

  get closed(): boolean {
    return this.closeReason !== undefined;
  }

  /** `opts.onReply` runs synchronously when the reply is dispatched, before any later line. */
  request(method: string, params: unknown, opts: { onReply?: (r: Reply) => void } = {}): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error(this.closeReason));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject, ...(opts.onReply ? { onReply: opts.onReply } : {}) });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params });
  }

  reply(id: RpcId, result: unknown): void {
    this.send({ id, result });
  }

  replyError(id: RpcId, code: number, message: string): void {
    this.send({ id, error: { code, message } });
  }

  close(reason: string): void {
    if (this.closed) return;
    this.closeReason = reason;
    for (const p of this.pending.values()) p.reject(new Error(reason));
    this.pending.clear();
    this.onClose(reason);
  }

  private send(msg: Record<string, unknown>): void {
    if (this.closed || this.output.destroyed || this.output.writableEnded) return;
    this.output.write(JSON.stringify(this.bare ? msg : { jsonrpc: '2.0', ...msg }) + '\n');
  }

  private receiveOversized({ prefix, bytes }: OversizedLine): void {
    if (this.closed) return;
    const msg = jsonPrefix(prefix);
    const id = msg['id'];
    const hasId = typeof id === 'number' || typeof id === 'string';
    const method = typeof msg['method'] === 'string' ? msg['method'] : undefined;
    const params = msg['params'];
    if (method !== undefined && (hasId || !('id' in msg))) {
      const kind = hasId ? 'request' : 'notification';
      const reason = `The agent’s ${method.slice(0, 160)} ${kind} was too large to read (${displayedBytes(bytes)}).`;
      if (hasId) this.replyError(id, MESSAGE_TOO_LARGE, reason);
      this.dispatch({ oversized: { kind, method, params, bytes, reason } });
    } else if (hasId && ('result' in msg || 'error' in msg)) {
      const pending = this.pending.get(id);
      const error = new OversizedReply(pending?.method ?? 'unmatched', bytes);
      this.pending.delete(id);
      this.dispatch({ oversized: { kind: 'reply', method: pending?.method, bytes, reason: error.message } });
      pending?.onReply?.({ error });
      pending?.reject(error);
    } else {
      this.dispatch({ oversized: { kind: 'unclassified', bytes,
        reason: `An unclassified message from the agent was too large to read (${displayedBytes(bytes)}).` } });
    }
  }

  protected receive(line: string): void {
    if (this.closed) return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      this.close('the agent sent a line that is not JSON');
      return;
    }
    if (!isRecord(msg) || (!this.bare && msg['jsonrpc'] !== '2.0')) {
      this.close('the agent sent a message that is not JSON-RPC 2.0');
      return;
    }
    const id = msg['id'];
    const hasId = typeof id === 'number' || typeof id === 'string';
    if (typeof msg['method'] === 'string') {
      if (hasId) this.dispatch({ request: { id, method: msg['method'], params: msg['params'] } });
      else this.dispatch({ notification: { method: msg['method'], params: msg['params'] } });
      return;
    }
    if (hasId && ('result' in msg || 'error' in msg)) {
      const p = this.pending.get(id);
      if (!p) return; // a response to nothing we asked; ignored
      this.pending.delete(id);
      const err = msg['error'];
      if (isRecord(err)) {
        const e = new RpcError(typeof err['code'] === 'number' ? err['code'] : 0, String(err['message'] ?? 'error'), err['data']);
        p.onReply?.({ error: e });
        p.reject(e);
      } else {
        p.onReply?.({ result: msg['result'] });
        p.resolve(msg['result']);
      }
      return;
    }
    this.close('the agent sent a message that is not JSON-RPC 2.0');
  }
}
