// SQLite's text length and substr stop at a NUL. Preview raw UTF-8 instead,
// and keep the next offset on a character boundary.
export function utf8Prefix(data, max) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
  let bytes = Math.min(max, buffer.length);
  while (bytes < buffer.length && bytes > 0 && (buffer[bytes] & 0xc0) === 0x80) bytes--;
  return {text:buffer.toString('utf8', 0, bytes),bytes};
}

export function retainedText(max) {
  let text = '', bytes = 0, saved = 0;
  return {
    add(value) {
      if (typeof value !== 'string' || !value) return;
      const size = Buffer.byteLength(value);
      if (bytes === saved && saved < max) {
        const part = size <= max - saved ? {text:value,bytes:size} : utf8Prefix(Buffer.from(value), max - saved);
        text += part.text;
        saved += part.bytes;
      }
      bytes += size;
    },
    get text() { return text; },
    get size() { return bytes; },
    get clipped() { return bytes > saved; },
  };
}
