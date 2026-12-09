// Generated for rh-mod by scripts/build-wire.mjs.

// src/adapters/acp/jsonrpc.ts
import { StringDecoder } from "node:string_decoder";
var MESSAGE_TOO_LARGE = -32001;
var DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;
var OVERSIZED_PREFIX_BYTES = 4096;
var RpcError = class extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
    this.name = "RpcError";
  }
  code;
  data;
};
var blockBytes = 65536;
var LineFramer = class {
  constructor(max, onLine, onOversized) {
    this.max = max;
    this.onLine = onLine;
    this.onOversized = onOversized;
  }
  max;
  onLine;
  onOversized;
  blocks = [];
  prefix;
  size = 0;
  get bufferedBytes() {
    return this.prefix?.length ?? Math.min(this.max, this.blocks.length * blockBytes);
  }
  push(chunk) {
    let at = 0;
    while (at < chunk.length) {
      const newline = chunk.indexOf(10, at);
      const part = chunk.subarray(at, newline < 0 ? chunk.length : newline);
      const size = this.size + part.length;
      if (!this.prefix && size > this.max) {
        const prefix = Buffer.alloc(Math.min(OVERSIZED_PREFIX_BYTES, size));
        this.blocks[0]?.copy(prefix, 0, 0, Math.min(this.size, prefix.length));
        if (this.size < prefix.length) part.copy(prefix, this.size, 0, prefix.length - this.size);
        this.blocks = [];
        this.prefix = prefix;
      } else if (!this.prefix) {
        if (newline >= 0 && this.size === 0) {
          this.line(part.toString("utf8"));
          at = newline + 1;
          continue;
        }
        for (let from = 0; from < part.length; ) {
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
  end() {
    if (!this.size) return;
    const bytes = this.size, prefix = this.prefix, blocks = this.blocks;
    this.blocks = [];
    this.prefix = void 0;
    this.size = 0;
    if (prefix) this.onOversized({ bytes, prefix: prefix.toString("utf8") });
    else {
      const decoder = new StringDecoder("utf8");
      let text = "";
      for (const [i, block] of blocks.entries())
        text += decoder.write(block.subarray(0, Math.min(blockBytes, bytes - i * blockBytes)));
      this.line(text + decoder.end());
    }
  }
  line(text) {
    if (text.trim() !== "") this.onLine(text.replace(/\r$/, ""));
  }
};
async function* lineFrames(input, max = DEFAULT_MAX_LINE_BYTES) {
  const frames = [];
  const framer = new LineFramer(max, (line) => frames.push({ line }), (oversized) => frames.push(oversized));
  for await (const chunk of input.iterator({ destroyOnReturn: false })) {
    framer.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    yield* frames;
    frames.length = 0;
  }
  framer.end();
  yield* frames;
}
function jsonPrefix(prefix) {
  let at = 0;
  const token = /\s*(?:"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|[{}\[\]:,]|(?:null|true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=[\s,}\]]))/y;
  const next = () => {
    token.lastIndex = at;
    const result = token.exec(prefix)?.[0];
    if (result !== void 0) at += result.length;
    return result?.trimStart();
  };
  function value(t, depth) {
    if (depth >= 24 || !t) return { complete: false };
    if (t === "{" || t === "[") {
      const object = t === "{" ? /* @__PURE__ */ Object.create(null) : null;
      const array = [];
      const close = object ? "}" : "]";
      let part = next();
      while (part !== close) {
        let key;
        if (object) {
          if (!part?.startsWith('"') || next() !== ":") break;
          key = JSON.parse(part);
          part = next();
        }
        const member = value(part, depth + 1);
        if (key !== void 0) object[key] = member.data;
        else if (member.data !== void 0) array.push(member.data);
        if (!member.complete) break;
        part = next();
        if (part !== ",") break;
        part = next();
      }
      return { data: object ?? array, complete: part === close };
    }
    if (/[,:}\]]/.test(t[0])) return { complete: false };
    return { data: JSON.parse(t), complete: true };
  }
  const data = value(next(), 0).data;
  return isRecord(data) ? data : /* @__PURE__ */ Object.create(null);
}
var displayedBytes = (bytes) => bytes.toLocaleString("en-US") + " bytes";
var OversizedReply = class extends RpcError {
  constructor(method, bytes) {
    super(MESSAGE_TOO_LARGE, `The agent\u2019s ${method} reply was too large to read (${displayedBytes(bytes)}).`);
    this.method = method;
    this.bytes = bytes;
  }
  method;
  bytes;
};
function isRecord(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
var JsonRpcConnection = class {
  /**
   * `bare`: messages without the `jsonrpc` member, both ways (Codex's app server speaks this way);
   * a received `jsonrpc` member is then neither required nor refused. Default: JSON-RPC 2.0 as written.
   */
  constructor(input, output, opts = {}) {
    this.output = output;
    this.bare = opts.bare === true;
    const framer = new LineFramer(
      opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
      (line) => this.receive(line),
      (oversized) => this.receiveOversized(oversized)
    );
    input.on("data", (d) => {
      if (!this.closed) framer.push(typeof d === "string" ? Buffer.from(d) : d);
    });
    input.on("end", () => {
      if (!this.closed) framer.end();
      if (opts.onEnd) opts.onEnd();
      else this.close("the agent closed its output");
    });
    input.on("error", (e) => this.close(`reading from the agent failed: ${e.message}`));
    output.on("error", (e) => this.close(`writing to the agent failed: ${e.message}`));
  }
  output;
  requestHandler;
  notificationHandler;
  oversizedHandler;
  backlog = [];
  /** Called once, with the reason, when the connection closes for any cause. */
  onClose = () => {
  };
  closeReason;
  nextId = 1;
  pending = /* @__PURE__ */ new Map();
  bare;
  set onRequest(f) {
    this.requestHandler = f;
    this.drain();
  }
  set onNotification(f) {
    this.notificationHandler = f;
    this.drain();
  }
  /** Attaches both handlers and hands over, in order, what arrived before. */
  attach(h) {
    this.requestHandler = h.onRequest;
    this.notificationHandler = h.onNotification;
    this.oversizedHandler = h.onOversized;
    this.drain();
  }
  drain() {
    if (!this.requestHandler || !this.notificationHandler) return;
    for (const m of this.backlog.splice(0)) this.dispatch(m);
  }
  dispatch(m) {
    if (!this.requestHandler || !this.notificationHandler || this.backlog.length) {
      this.backlog.push(m);
      return;
    }
    if ("request" in m) this.requestHandler(m.request);
    else if ("notification" in m) this.notificationHandler(m.notification);
    else this.oversizedHandler?.(m.oversized);
  }
  get closed() {
    return this.closeReason !== void 0;
  }
  /** `opts.onReply` runs synchronously when the reply is dispatched, before any later line. */
  request(method, params, opts = {}) {
    if (this.closed) return Promise.reject(new Error(this.closeReason));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject, ...opts.onReply ? { onReply: opts.onReply } : {} });
      this.send({ id, method, params });
    });
  }
  notify(method, params) {
    this.send({ method, params });
  }
  reply(id, result) {
    this.send({ id, result });
  }
  replyError(id, code, message) {
    this.send({ id, error: { code, message } });
  }
  close(reason) {
    if (this.closed) return;
    this.closeReason = reason;
    for (const p of this.pending.values()) p.reject(new Error(reason));
    this.pending.clear();
    this.onClose(reason);
  }
  send(msg) {
    if (this.closed || this.output.destroyed || this.output.writableEnded) return;
    this.output.write(JSON.stringify(this.bare ? msg : { jsonrpc: "2.0", ...msg }) + "\n");
  }
  receiveOversized({ prefix, bytes }) {
    if (this.closed) return;
    const msg = jsonPrefix(prefix);
    const id = msg["id"];
    const hasId = typeof id === "number" || typeof id === "string";
    const method = typeof msg["method"] === "string" ? msg["method"] : void 0;
    const params = msg["params"];
    if (method !== void 0 && (hasId || !("id" in msg))) {
      const kind = hasId ? "request" : "notification";
      const reason = `The agent\u2019s ${method.slice(0, 160)} ${kind} was too large to read (${displayedBytes(bytes)}).`;
      if (hasId) this.replyError(id, MESSAGE_TOO_LARGE, reason);
      this.dispatch({ oversized: { kind, method, params, bytes, reason } });
    } else if (hasId && ("result" in msg || "error" in msg)) {
      const pending = this.pending.get(id);
      const error = new OversizedReply(pending?.method ?? "unmatched", bytes);
      this.pending.delete(id);
      this.dispatch({ oversized: { kind: "reply", method: pending?.method, bytes, reason: error.message } });
      pending?.onReply?.({ error });
      pending?.reject(error);
    } else {
      this.dispatch({ oversized: {
        kind: "unclassified",
        bytes,
        reason: `An unclassified message from the agent was too large to read (${displayedBytes(bytes)}).`
      } });
    }
  }
  receive(line) {
    if (this.closed) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.close("the agent sent a line that is not JSON");
      return;
    }
    if (!isRecord(msg) || !this.bare && msg["jsonrpc"] !== "2.0") {
      this.close("the agent sent a message that is not JSON-RPC 2.0");
      return;
    }
    const id = msg["id"];
    const hasId = typeof id === "number" || typeof id === "string";
    if (typeof msg["method"] === "string") {
      if (hasId) this.dispatch({ request: { id, method: msg["method"], params: msg["params"] } });
      else this.dispatch({ notification: { method: msg["method"], params: msg["params"] } });
      return;
    }
    if (hasId && ("result" in msg || "error" in msg)) {
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      const err = msg["error"];
      if (isRecord(err)) {
        const e = new RpcError(typeof err["code"] === "number" ? err["code"] : 0, String(err["message"] ?? "error"), err["data"]);
        p.onReply?.({ error: e });
        p.reject(e);
      } else {
        p.onReply?.({ result: msg["result"] });
        p.resolve(msg["result"]);
      }
      return;
    }
    this.close("the agent sent a message that is not JSON-RPC 2.0");
  }
};

// src/process/spawn.ts
import { spawn } from "node:child_process";
function isHomeKey(key) {
  return /^(HOME|USER|LOGNAME|USERPROFILE|HOMEDRIVE|HOMEPATH)$/.test(key) || key.startsWith("XDG_");
}
var SIGN_IN_KEYS = {
  "claude-code": ["CLAUDE_CONFIG_DIR"],
  codex: ["CODEX_HOME"],
  opencode: ["OPENCODE_CONFIG_DIR"]
};
var OWN_ISOLATION_KEY = {
  "claude-code": "CLAUDE_CONFIG_DIR",
  opencode: "OPENCODE_CONFIG_DIR"
};
var ALL_SIGN_IN_KEYS = new Set(Object.values(SIGN_IN_KEYS).flat());
function harnessKey(harness) {
  return harness.trim().toLowerCase();
}
function isGuardedKey(harness, key) {
  if (isHomeKey(key)) return true;
  return ALL_SIGN_IN_KEYS.has(key) && OWN_ISOLATION_KEY[harnessKey(harness)] !== key;
}
var CONFIG_HINT = {
  "claude-code": "Redirect its configuration with CLAUDE_CONFIG_DIR only.",
  codex: "Codex keeps its configuration and sign-in together. It uses the CODEX_HOME inherited by the mod.",
  opencode: "Redirect its configuration with OPENCODE_CONFIG_DIR only."
};
function childEnv(base = process.env) {
  const env = { ...base };
  for (const k of Object.keys(env)) if (/^RH_MOD_.*(TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL)/i.test(k)) delete env[k];
  return env;
}
var HomeRedirectRefused = class extends Error {
  constructor(harness, keys) {
    super(
      `Could not start ${harness}: changing ${keys.join(", ")} would redirect the agent's home or sign-in folders. ` + (CONFIG_HINT[harnessKey(harness)] ?? "Redirect its configuration with the coding agent's own configuration variable only.")
    );
    this.harness = harness;
    this.keys = keys;
    this.name = "HomeRedirectRefused";
  }
  harness;
  keys;
};
function harnessEnv(harness, extra = {}, base = process.env) {
  const changed = Object.keys(extra).filter((k) => isGuardedKey(harness, k) && extra[k] !== base[k]).sort();
  if (changed.length) throw new HomeRedirectRefused(harness, changed);
  const env = { ...base };
  for (const [k, v] of Object.entries(extra)) if (v !== void 0) env[k] = v;
  return childEnv(env);
}
var groupLeaders = /* @__PURE__ */ new WeakSet();
var stoppedGroups = /* @__PURE__ */ new WeakSet();
function spawnHarness(harness, bin, args, opts) {
  const detached = opts.detached ?? process.platform !== "win32";
  const child = spawn(bin, args, {
    cwd: opts.cwd,
    env: harnessEnv(harness, opts.env),
    stdio: opts.stdio,
    detached
  });
  if (detached && child.pid !== void 0) groupLeaders.add(child);
  return child;
}
var STOP_GRACE_MS = 5e3;
var KILL_CONFIRM_MS = 2e3;
function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
function signalGroup(pid, sig) {
  try {
    process.kill(-pid, sig);
  } catch {
  }
}
function waitGroupGone(pid, ms) {
  if (!groupAlive(pid)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const deadline = Date.now() + ms;
    const poll = setInterval(() => {
      if (!groupAlive(pid)) {
        clearInterval(poll);
        resolve(true);
      } else if (Date.now() >= deadline) {
        clearInterval(poll);
        resolve(false);
      }
    }, 25);
  });
}
async function drainGroup(child, graceMs, confirmMs, alreadyTermed) {
  const pid = child.pid;
  if (pid === void 0 || pid <= 1 || stoppedGroups.has(child)) return;
  stoppedGroups.add(child);
  if (!groupAlive(pid)) return;
  if (!alreadyTermed) signalGroup(pid, "SIGTERM");
  if (await waitGroupGone(pid, alreadyTermed ? Math.min(graceMs, 400) : graceMs)) return;
  signalGroup(pid, "SIGKILL");
  await waitGroupGone(pid, confirmMs);
}
async function stopChild(child, graceMs = STOP_GRACE_MS, confirmMs = KILL_CONFIRM_MS, opts) {
  const pid = child.pid !== void 0 ? { pid: child.pid } : {};
  const useGroup = process.platform !== "win32" && child.pid !== void 0 && child.pid > 1 && (opts?.processGroup ?? groupLeaders.has(child));
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (exited()) {
    if (useGroup) await drainGroup(child, graceMs, confirmMs, false);
    return { kind: "already-exited", ...pid };
  }
  const gone = new Promise((resolve) => child.once("exit", () => resolve()));
  const within = (ms) => new Promise((resolve) => {
    const t = setTimeout(() => resolve(exited()), ms);
    void gone.then(() => {
      clearTimeout(t);
      resolve(true);
    });
  });
  if (useGroup) signalGroup(child.pid, "SIGTERM");
  else child.kill("SIGTERM");
  if (await within(graceMs)) {
    if (useGroup) await drainGroup(child, graceMs, confirmMs, true);
    return { kind: "stopped", ...pid };
  }
  if (useGroup) signalGroup(child.pid, "SIGKILL");
  child.kill("SIGKILL");
  if (await within(confirmMs)) {
    if (useGroup) {
      stoppedGroups.add(child);
      if (groupAlive(child.pid)) {
        signalGroup(child.pid, "SIGKILL");
        await waitGroupGone(child.pid, confirmMs);
      }
    }
    return { kind: "killed", afterMs: graceMs, ...pid };
  }
  return { kind: "still-running", ...pid };
}

// src/adapters/codex/app-server-wire.ts
var initializeParams = (version) => ({ clientInfo: { name: "rh-mod", version }, capabilities: { experimentalApi: true } });
var textInput = (text) => [{ type: "text", text, text_elements: [] }];
var turnStartParams = (threadId, text, clientId, mode = {}) => ({ threadId, input: textInput(text), clientUserMessageId: clientId, ...mode });
var turnInterruptParams = (threadId, turnId) => ({ threadId, turnId });

// src/contract/session-usage.ts
import { createHash } from "node:crypto";
var turnIdMax = 128;
function boundedId(id) {
  return id.length <= turnIdMax ? id : `sha256:${createHash("sha256").update(id).digest("hex")}`;
}

// src/adapters/codex/turn-usage.ts
var count = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : void 0;
var record = (v) => typeof v === "object" && v !== null && !Array.isArray(v) ? v : void 0;
function breakdownOf(raw) {
  const b = record(raw);
  let input = count(b?.["inputTokens"]);
  let cached = count(b?.["cachedInputTokens"]);
  const output = count(b?.["outputTokens"]);
  if (input !== void 0 && cached !== void 0 && cached > input) {
    input = void 0;
    cached = void 0;
  }
  return input === void 0 && cached === void 0 && output === void 0 ? void 0 : { input, cached, output };
}
var delta = (end, base) => end !== void 0 && base !== void 0 && end >= base ? end - base : void 0;
function baselineFrom(total, last) {
  if (last === void 0) return null;
  let input = delta(total.input, last.input);
  let cached = delta(total.cached, last.cached);
  const output = delta(total.output, last.output);
  if (input !== void 0 && cached !== void 0 && cached > input) {
    input = void 0;
    cached = void 0;
  }
  return input === void 0 && cached === void 0 && output === void 0 ? null : { input, cached, output };
}
var CodexTurnUsage = class {
  /** `fresh`: a new thread, whose total starts at zero. */
  constructor(fresh, now = Date.now) {
    this.now = now;
    if (fresh) this.held = { input: 0, cached: 0, output: 0 };
  }
  now;
  /** The thread's total as last told; undefined: not known (a resumed thread before any total). */
  held;
  /** Each running turn's baseline (null: not known) and when it started. */
  started = /* @__PURE__ */ new Map();
  /** The thread's model, once the open's reply names it; absent: not known, and left out. */
  model;
  figures(base, end, told) {
    const figures = {};
    if (base !== null && end !== void 0 && told) {
      const input = delta(end.input, base.input), cached = delta(end.cached, base.cached), output = delta(end.output, base.output);
      if (input !== void 0 && cached !== void 0 && cached <= input) Object.assign(figures, { input_tokens: input - cached, cached_input_tokens: cached });
      if (output !== void 0) figures.output_tokens = output;
    }
    return figures;
  }
  /** A `thread/tokenUsage/updated`: the total held from now on (also a replayed one: it is baseline, not usage). */
  total(params) {
    const p = record(params);
    const tokenUsage = record(p?.["tokenUsage"]);
    const t = breakdownOf(tokenUsage?.["total"]);
    if (t === void 0) return;
    const last = breakdownOf(tokenUsage?.["last"]);
    const notifTurnId = typeof p?.["turnId"] === "string" ? p["turnId"] : void 0;
    this.held = t;
    for (const [turnId, s] of this.started) {
      if (notifTurnId !== void 0 && notifTurnId !== turnId) {
        if (s.base === null && !s.told) s.base = t;
        continue;
      }
      if (s.base === null && !s.told) s.base = baselineFrom(t, last);
      s.told = true;
    }
  }
  turnStarted(turnId) {
    if (!this.started.has(turnId)) this.started.set(turnId, { base: this.held ?? null, at: this.now(), told: false });
  }
  /** Current in-progress usage figures for a running turn, or undefined when none are known yet. */
  current(turnId) {
    const s = this.started.get(turnId);
    if (!s) return void 0;
    const figures = this.figures(s.base, this.held, s.told);
    return Object.keys(figures).length > 0 ? figures : void 0;
  }
  /** A `turn/completed`: the turn's record, or undefined for a turn not seen starting here. */
  turnCompleted(turnId) {
    const s = this.started.get(turnId);
    if (!s) return void 0;
    this.started.delete(turnId);
    const out = { turn_id: boundedId(turnId), elapsed_ms: Math.max(0, this.now() - s.at) };
    const figures = this.figures(s.base, this.held, s.told);
    Object.assign(out, figures);
    if (this.model !== void 0) {
      out.model = this.model;
      if (Object.keys(figures).length > 0) out.model_usage = [{ model: this.model, ...figures }];
    }
    return out;
  }
};

// src/adapters/acp/protocol.ts
var CLIENT_CAPABILITIES = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };
function isRecord2(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// src/adapters/claude-code/stream.ts
function usageFromResult(result, roundTrips) {
  const u = isRecord2(result["usage"]) ? result["usage"] : {};
  const usage = { roundTrips };
  setNum(usage, "inputTokens", u["input_tokens"]);
  setNum(usage, "outputTokens", u["output_tokens"]);
  setNum(usage, "cacheReadTokens", u["cache_read_input_tokens"]);
  setNum(usage, "cacheWriteTokens", u["cache_creation_input_tokens"]);
  setNum(usage, "costUsd", result["total_cost_usd"]);
  return usage;
}
function setNum(target, key, v) {
  if (typeof v === "number" && Number.isFinite(v)) target[key] = v;
}
var StreamMapper = class {
  sessionId;
  /** The `init` event, untouched (tools, mcp_servers, model). */
  init;
  result;
  hooks = [];
  toolResults = [];
  assistantText = [];
  messageUsage = /* @__PURE__ */ new Map();
  toolIds = /* @__PURE__ */ new Set();
  ended = false;
  /** One line of the stream. Lines that are not JSON objects are ignored. */
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return [];
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      return [];
    }
    return isRecord2(ev) ? this.feed(ev) : [];
  }
  feed(ev) {
    const out = [];
    const type = ev["type"];
    if (type === "system") {
      const subtype = ev["subtype"];
      if (subtype === "init" && !this.init) {
        this.init = ev;
        if (typeof ev["session_id"] === "string") this.sessionId = ev["session_id"];
        out.push({ type: "started", sessionRef: this.sessionId ?? "" }, { type: "turn_started" });
      } else if (subtype === "hook_started" || subtype === "hook_response") {
        const seen = {
          event: String(ev["hook_event"] ?? "?"),
          name: String(ev["hook_name"] ?? ""),
          phase: subtype === "hook_started" ? "started" : "response"
        };
        if (typeof ev["output"] === "string") seen.output = ev["output"];
        if (typeof ev["exit_code"] === "number") seen.exitCode = ev["exit_code"];
        this.hooks.push(seen);
      }
    } else if (type === "assistant" && isRecord2(ev["message"])) {
      const msg = ev["message"];
      const id = typeof msg["id"] === "string" ? msg["id"] : void 0;
      if (id && isRecord2(msg["usage"])) this.messageUsage.set(id, msg["usage"]);
      for (const block of Array.isArray(msg["content"]) ? msg["content"] : []) {
        if (!isRecord2(block)) continue;
        if (block["type"] === "tool_use" && typeof block["id"] === "string" && typeof block["name"] === "string") {
          if (this.toolIds.has(block["id"])) continue;
          this.toolIds.add(block["id"]);
          out.push({ type: "tool_call", name: block["name"], builtin: !block["name"].startsWith("mcp__") });
        } else if (block["type"] === "text" && typeof block["text"] === "string") {
          this.assistantText.push(block["text"]);
        }
      }
    } else if (type === "user" && isRecord2(ev["message"])) {
      const content = ev["message"]["content"];
      for (const block of Array.isArray(content) ? content : []) {
        if (isRecord2(block) && block["type"] === "tool_result" && typeof block["tool_use_id"] === "string") {
          this.toolResults.push({
            callId: block["tool_use_id"],
            isError: block["is_error"] === true,
            text: textOf(block["content"])
          });
        }
      }
    } else if (type === "result") {
      this.result = ev;
      if (!this.sessionId && typeof ev["session_id"] === "string") this.sessionId = ev["session_id"];
      out.push({ type: "turn_ended", usage: this.usage() });
      out.push({ type: "ended", outcome: outcomeOf(ev), final: finalOf(ev) });
      this.ended = true;
    }
    return out;
  }
  /** The process exited. Emits `ended` if the stream did not. */
  finish(exitCode, signal, stopped) {
    if (this.ended) return [];
    this.ended = true;
    const out = [];
    if (this.init) out.push({ type: "turn_ended", usage: this.usage() });
    const outcome = stopped ?? { kind: "failed", reason: `Claude Code exited without a result (${signal ?? `exit ${exitCode}`})` };
    out.push({ type: "ended", outcome });
    return out;
  }
  get roundTrips() {
    return this.messageUsage.size;
  }
  usage() {
    if (this.result) return usageFromResult(this.result, this.roundTrips);
    const usage = { roundTrips: this.roundTrips };
    let input = 0, output = 0, read = 0, write = 0;
    for (const u of this.messageUsage.values()) {
      input += num(u["input_tokens"]);
      output += num(u["output_tokens"]);
      read += num(u["cache_read_input_tokens"]);
      write += num(u["cache_creation_input_tokens"]);
    }
    if (this.messageUsage.size) {
      usage.inputTokens = input;
      usage.outputTokens = output;
      usage.cacheReadTokens = read;
      usage.cacheWriteTokens = write;
    }
    return usage;
  }
};
function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
function finalOf(result) {
  const turns = result["num_turns"], cost = result["total_cost_usd"];
  return { ...typeof turns === "number" ? { turns } : {}, ...typeof cost === "number" ? { costUsd: cost } : {} };
}
function outcomeOf(result) {
  if (result["subtype"] === "success" && result["is_error"] !== true) return { kind: "completed" };
  const limit = result["subtype"] === "error_max_turns" ? "turn_limit" : result["subtype"] === "error_max_budget_usd" ? "cost_limit" : void 0;
  if (limit) return { kind: "failed", reason: limit };
  const detail = typeof result["result"] === "string" && result["result"] ? `: ${result["result"].slice(0, 200)}` : "";
  return { kind: "failed", reason: `${String(result["subtype"] ?? "error")}${detail}` };
}
function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => isRecord2(b) && typeof b["text"] === "string" ? b["text"] : "").filter(Boolean).join("\n");
  }
  return "";
}

// src/contract/harness-offer.ts
function claudeCodeLogin(statusOutput) {
  if (statusOutput === void 0) return void 0;
  let method;
  try {
    method = JSON.parse(statusOutput)?.authMethod;
  } catch {
    return void 0;
  }
  switch (method) {
    case "claude.ai":
      return { kind: "subscription" };
    case "api_key":
    case "api_key_helper":
      return { kind: "api_key" };
    case "third_party":
      return { kind: "third_party" };
    case "none":
      return { kind: "none" };
    default:
      return void 0;
  }
}
export {
  CLIENT_CAPABILITIES,
  CodexTurnUsage,
  DEFAULT_MAX_LINE_BYTES,
  JsonRpcConnection,
  LineFramer,
  OVERSIZED_PREFIX_BYTES,
  OversizedReply,
  StreamMapper,
  claudeCodeLogin,
  displayedBytes,
  initializeParams,
  jsonPrefix,
  lineFrames,
  spawnHarness,
  stopChild,
  turnInterruptParams,
  turnStartParams
};
