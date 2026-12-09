// Preloaded by gateway fixtures, including detached catalogue refreshes. No request leaves a test.
const localFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  if (String(url) === 'https://openrouter.ai/api/v1/models') {
    if (process.env.RH_MOD_TEST_SCORE_SLOW === '1') {
      const {writeFile} = await import('node:fs/promises');
      await writeFile(process.env.RH_MOD_TEST_SCORE_MARKER, 'started');
      await new Promise(resolve => options.signal.addEventListener('abort', resolve, {once:true}));
      await writeFile(process.env.RH_MOD_TEST_SCORE_MARKER, 'timed out').catch(() => {});
    }
    throw Error('Network disabled by the test fixture');
  }
  if (String(url) !== 'https://models.dev/api.json') return localFetch(url, options);
  const {signal} = options;
  if (process.env.RH_MOD_TEST_CATALOGUE_SLOW === '1') {
    const {writeFile} = await import('node:fs/promises');
    await writeFile(process.env.RH_MOD_TEST_CATALOGUE_MARKER, 'started');
    await new Promise(resolve => signal.addEventListener('abort', resolve, {once:true}));
    await writeFile(process.env.RH_MOD_TEST_CATALOGUE_MARKER, 'timed out').catch(() => {});
  }
  throw Error('Network disabled by the test fixture');
};
