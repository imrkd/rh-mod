import { StringDecoder } from 'node:string_decoder';

const omitted = Symbol('omitted');
const punctuation = '{}[],:';
const space = c => c === ' ' || c === '\t' || c === '\r' || c === '\n';
const invalid = () => Error('Invalid JSON from the agent.');

// Read one JSON document, retaining only selected fields. A selector is true
// for a whole value, an object of field selectors, or [selector] for array
// entries. 'smallText' skips strings too large to match a gateway instruction.
// Input bytes and retained JSON are accounted separately.
export async function projectJson(input, fields, max, source) {
  let bytes = 0, kept = 0, overflow = false;
  async function* tokens() {
    const decoder = new StringDecoder('utf8');
    let mode, parts = [], length = 0, escape = false, hex = 0;
    const append = part => {
      length += Buffer.byteLength(part);
      if (length > max) parts = null;
      else parts.push(part);
    };
    const finish = () => {
      const raw = parts?.join('');
      const token = { value: raw === undefined ? omitted : JSON.parse(raw), length };
      if (mode !== 'string' && raw === undefined) throw invalid();
      mode = undefined;
      parts = [];
      length = 0;
      return token;
    };
    async function* decoded() {
      for await (const chunk of input) {
        bytes += chunk.length;
        yield decoder.write(chunk);
      }
      yield decoder.end();
    }
    for await (const chunk of decoded()) {
      for (let i = 0; i < chunk.length;) {
        if (!mode) {
          const c = chunk[i];
          if (space(c)) { i++; continue; }
          if (punctuation.includes(c)) { i++; yield c; continue; }
          mode = c === '"' ? 'string' : 'primitive';
          if (mode === 'string') { append('"'); i++; }
        }
        const start = i;
        if (mode === 'string') {
          let closed = false;
          for (; i < chunk.length;) {
            const c = chunk[i++];
            if (hex) {
              if (!/[\da-fA-F]/.test(c)) throw invalid();
              hex--;
            } else if (escape) {
              if (c === 'u') hex = 4;
              else if (!'"\\/bfnrt'.includes(c)) throw invalid();
              escape = false;
            } else if (c === '"') { closed = true; break; }
            else if (c === '\\') escape = true;
            else if (c < ' ') throw invalid();
          }
          append(chunk.slice(start, i));
          if (closed) yield finish();
        } else {
          while (i < chunk.length && !space(chunk[i]) && !punctuation.includes(chunk[i])) i++;
          append(chunk.slice(start, i));
          if (i < chunk.length) yield finish();
        }
      }
    }
    if (mode === 'string') throw invalid();
    if (mode) yield finish();
  }

  const iterator = tokens();
  const next = async () => (await iterator.next()).value;
  const retain = length => {
    kept += length;
    if (kept > max) overflow = true;
    return !overflow;
  };
  async function read(token, select, depth = 0) {
    if (depth > 64 || token === undefined) throw invalid();
    if (token === '{' || token === '[') {
      const object = token === '{';
      const close = object ? '}' : ']';
      const full = select === true;
      const wanted = select && (full || (object ? !Array.isArray(select) && typeof select === 'object' : Array.isArray(select)));
      const value = wanted && retain(2) ? (object ? {} : []) : undefined;
      let t = await next();
      if (t === close) return value;
      for (;;) {
        let key, keyBytes, child;
        if (object) {
          key = t?.value;
          if ((typeof key !== 'string' && key !== omitted) || await next() !== ':') throw invalid();
          keyBytes = t.length;
          if (value && key === omitted && full) overflow = true;
          child = full ? true : key !== omitted && Object.hasOwn(select || {}, key) ? select[key] : false;
          t = await next();
        } else child = full ? true : select?.[0];
        const take = value && child && !overflow && retain(object ? 2 + keyBytes : 1);
        const member = await read(t, take && child, depth + 1);
        if (take && member !== undefined && !overflow) {
          if (object) Object.defineProperty(value, key, {value:member, enumerable:true, configurable:true, writable:true});
          else value.push(member);
        } else if (value && !object && !overflow) value.push(null);
        t = await next();
        if (t === close) return value;
        if (t !== ',') throw invalid();
        t = await next();
      }
    }
    if (typeof token !== 'object') throw invalid();
    if (!select || overflow) return;
    if (select === 'smallText' && (typeof token.value !== 'string' || token.value.length > 64000)) return;
    if (token.value === omitted) overflow = true;
    else if (retain(token.length)) return token.value;
  }
  try {
    const first = await next();
    const result = first === undefined ? undefined : await read(first, fields);
    if (await next() !== undefined) throw invalid();
    if (overflow) {
      const error = Error(source + ' was too large to read (' + bytes.toLocaleString('en-US') + ' bytes).');
      error.code = 'OUTPUT_TOO_LARGE';
      error.bytes = bytes;
      throw error;
    }
    return result;
  } finally {
    await iterator.return();
  }
}
