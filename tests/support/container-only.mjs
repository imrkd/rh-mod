// Importing this file stops a test that was started outside the test container.
if (process.env.RH_MOD_TEST_CONTAINER !== '1') {
  console.error('This test runs only in the test container (see tests/README.md):\n' +
    '  node scripts/test-in-container.mjs node ' + process.argv.slice(1).join(' '));
  process.exit(2);
}
