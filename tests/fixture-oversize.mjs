// Generate at the transport, not in a command argument, and never log the payload.
const oversizedBytes = 9 * 1024 * 1024;
const write = chunk => new Promise((resolve, reject) =>
  process.stdout.write(chunk, error => error ? reject(error) : resolve()));

export async function oversized(message, split = false) {
  const [prefix, suffix] = JSON.stringify(message).split('FIXTURE_OVERSIZED_BODY');
  let remaining = oversizedBytes - Buffer.byteLength(prefix + suffix);
  const chunk = Buffer.alloc(split ? 32768 : remaining, 'x');
  await write(prefix);
  while (remaining > 0) {
    if (split && remaining < 1024 * 1024 && remaining + chunk.length >= 1024 * 1024)
      await new Promise(resolve => setTimeout(resolve, 120));
    const bytes = Math.min(remaining, chunk.length);
    await write(chunk.subarray(0, bytes));
    remaining -= bytes;
  }
  await write(suffix + '\n');
}
