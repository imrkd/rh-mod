# Working on rh-mod

The marketplace manifest lives in `.claude-plugin/marketplace.json` and the installable Claude Code mod lives in `plugins/rh/`. Its `skills/` directory ships with the mod.

Start with the [architecture guide](./docs/architecture.md).

Run every test in a disposable container, including every suite and fixture script you or an agent runs. Use `node scripts/test-in-container.mjs <command>` for the unit tests, `claude plugin validate`, `claude plugin test` and installed-binary suites. See the [test guide](./tests/README.md). Run every suite the change can affect before calling it done.
