# Testing rh-mod

Run from the repository root with Node and Docker. The runner copies the checkout into a fresh Linux container with pinned harness binaries. Tests have no external network access and cannot change the host checkout.

**Unit (`test:unit`)** checks the gateway, worktrees, hooks, rendering and wire build with local fixtures.

```sh
node scripts/test-in-container.mjs sh -c 'node --test tests/*.test.mjs'
```

**Plugin (`test:plugin`)** validates the marketplace and plugin manifests and runs Claude Code's plugin test kit against the hooks, commands and pane.

```sh
node scripts/test-in-container.mjs claude plugin validate .
node scripts/test-in-container.mjs claude plugin validate plugins/rh
node scripts/test-in-container.mjs claude plugin test plugins/rh
```

**Installed (`test:installed`)** checks the pane, delegated journeys, permissions, steering, native settings, and marketplace installation from a clean clone against the pinned binaries. Run them all concurrently (each in its own container, 4 at a time by default; override with `--concurrency N` or `RH_MOD_CONTAINER_CONCURRENCY`), or run any single suite:

```sh
node scripts/test-in-container.mjs --installed
```

Individual suites:

```sh
node scripts/test-in-container.mjs node tests/installed-pane.mjs
node scripts/test-in-container.mjs node tests/review-journey.mjs
node scripts/test-in-container.mjs node tests/public-install.mjs
node scripts/test-in-container.mjs node tests/package-install.mjs
node scripts/test-in-container.mjs node tests/claude-handoff.mjs
node scripts/test-in-container.mjs node tests/claude-native.mjs
node scripts/test-in-container.mjs node tests/installed-antigravity-write.mjs
node scripts/test-in-container.mjs node tests/installed-clis.mjs
node scripts/test-in-container.mjs node tests/installed-native-settings.mjs
node scripts/test-in-container.mjs node tests/installed-permission.mjs
node scripts/test-in-container.mjs node tests/installed-steering.mjs
node scripts/test-in-container.mjs node tests/model-routes.mjs
```

Installed harness checks use the project skills in `tests/fixtures/example-repo/`.

To regenerate the checked Settings renders, run `node scripts/test-in-container.mjs --out tests/fixtures/renders node tests/fixtures/terminal-renders.mjs`.

GitHub Actions (`.github/workflows/ci.yml`) runs the unit suite, strict plugin manifest validation (`--strict`), and `claude plugin test` in this container on pushes to `main`, pull requests, and manual dispatch; the installed suites stay local.
