# Testing

**English** · [繁體中文](testing.zh-TW.md) · [README](../README.md)

Use Node.js 22+, Docker Engine and the Compose plugin on Linux. Run suites one at a time. Use dedicated acceptance files only. Reports and private fixture data belong in ignored `test-results/` and `.state/`.

## Isolated Penpot 2.20.0

Run from a development checkout without site-specific overrides. The first two commands need no Penpot site. Wait for the backend to start before creating the fixture.

```bash
npm ci
npm run check && npm test && npm run build
npm run browser:install
docker compose --env-file .env.example -f compose.dev.yaml up -d
docker compose --env-file .env.example -f test/compose.yaml --profile faults up -d
npm run fixture:setup
export PENPOT_MCP_ROUTING=paired
npm run test:setup
npm run test:editor
npm run test:preview
npm run test:save-race
npm run test:faults
npm run test:acceptance
npm run test:changes
npm run test:reads
```

[Test Compose](../test/compose.yaml) pins the four Penpot images. The fixture uses loopback port 19001, the private development MCP service uses 14401 and 14402 and the timeout service uses 14411 and 14412. Fixed credentials and relaxed authentication are for disposable, local tests only. [Fixture setup](../test/setup-fixture.ts) creates or reuses two files, writes `.state/fixture-220-targets.json` and renews `.state/fixture-220-session.json`.

| Suite | What to check |
|---|---|
| `npm run check && npm test` | Strict types for source and tests, unit tests, HTTP authorization, session files, URL handling, queue cancellation, resource guards and operator recovery |
| `npm run test:setup` | Empty installation with the Traditional Chinese wizard, password login, repeat setup, exclusive lock, shared stdio, protected export, offline sidecar, real saved read, revocation, locating interrupted files and upgrade rollback |
| `npm run test:acceptance` | Build, stdio, PNG, four clients sharing one credential, cross-file overlap, isolated credentials, version conflict before dispatch and exclusive management |
| `npm run test:editor` | Competing sessions, late sockets, native waits, rejection, navigation, pages and PNG/SVG. A simulated backend rejection exercises the actual Plugin and rollback warning |
| `npm run test:preview` | Compare 40 live 1× PNGs with official exports and 0.5× and 0.25× PNGs with native exports at matching scales. Check snapshot replay, missing boards, version conflicts, ordering and fresh output after an edit. Append `-- --benchmark` to rotate through concurrency settings 1, 2, 4 and the configured value on the same snapshot |
| `npm run test:preview-skia -- --single` | [Single-editor measurements](performance.md#single-editor-concurrency-and-pixel-readback) on the local paired 2.20.0 fixture. Measures how long native PNG export blocks before returning a Promise and compares ordinary, one-pixel-first and repeated WebGL2 reads. Verifies the PNGs against individual exports. Writes `test-results/preview-single.json`. |
| `npm run test:preview-skia` | Optional [2.20.0 experiment](performance.md#experimental-local-redraw-on-2200). Use the local fixture in paired mode. Opens up to three Chromium editors independently of the gateway pool. Allow several GiB of extra RAM. Checks 40 fresh full-size PNGs per call, immediate edits, delayed collaboration events and eight effects. Results go to `test-results/preview-skia.json`. |
| `npm run test:save-race` | Check overlapping saves, disconnect the explicit Plugin session during a native save check and verify reviewed discard, pause Chromium during a call, delay delivery by 30 seconds to test a save-confirming restart, then verify partial-save recovery after an SDK timeout. Local fixture only |
| `npm run test:faults` | Browser loss, timeouts, startup, shutdown under load, recovery reads and retry. Use only the local fixture |
| `npm run test:reads` | Team and project discovery, conditional reads, matching 3,000-shape scans, second page, selective results and write visibility |
| `npm run test:research` | [Disposable team study](write-research.md) of team search, permission revocation, text updates, stale revisions, collaboration and snapshot restore. Restricted to the local fixture |
| `npm run test:changes` | Isolated HTTP MCP test with disk recovery, eight editors and a reader, stale plans, 1,000 rectangles, a two-target edit, forced plugin routing, text and local instances. Compares original PNG bytes, fixed boards, both Flex axes and native reflow with the plugin, including cold reopen and paint order. `apply-changes.json` records a single run |
| `npm run bench:changes` | [HTTP MCP write timings](performance.md) for `apply_changes` and official Plugin scripts, including eight clients sharing a credential. Uses a disposable local team and writes `test-results/mcp-writes.json` |
| `npm run test:write-agents` | Browserless FIFO, stale plans, cross-file overlap and lost acknowledgement |
| `npm run bench:write`, `npm run bench:write-agents` | [Matched write measurements](write-research.md) for single and bulk rectangle edits and bursts from eight simulated agents. Run sequentially and allow several minutes |
| `npm run test:write-design` | Compare rectangles, flex spacing, text positions, component propagation and overrides on reopen. Save PNGs and a difference report |
| `npm run test:isolation` | Linux browser memory and disconnect impact with independent and shared Chromium |
| `npm run test:load`, `npm run test:reclamation`, `npm run test:diagnostics` | [Performance](performance.md), saturation, persistence, explicit and idle release and logging overhead |

## Release checks

- `npm run test:official` needs network access. It checks six MCP files for equality between [2.20.0](https://github.com/penpot/penpot/releases/tag/2.20.0) and [2.20.1-RC2](https://github.com/penpot/penpot/releases/tag/2.20.1-RC2) and checks that four read commands exist. It cannot establish runtime compatibility.
- Run `npm run test:legacy` for the 2.18.6 stack. This includes overlapping saves, continuously changing shapes, a new refused save after blur with a changed position, warning-labelled saved reads and explicit local discard of the test edit. Run `node --import tsx test/compatibility.ts --subpath` to exercise 2.20.0 under `/penpot/`. Each creates a temporary Compose project on 19002, 14421 and 14422, signs in, reads, edits, confirms saving, reopens, exports PNG and checks an explicit Browser batch before removing its own test volumes. The subpath suite also compares the saved original fill against the uploaded PNG.
- For `npm run test:candidate`, supply verified `RC_FRONTEND_DIGEST`, `RC_BACKEND_DIGEST`, `RC_EXPORTER_DIGEST` and `RC_MCP_DIGEST` as 64 hex digits each. Missing values stop the test before deployment. The RC has only been checked at source level here.
- `npm run package:linux` emits a bundle and SHA-256 file for the Docker daemon's Linux architecture. Verify the checksum in `test-results/` and extract to a clean directory. Follow the [Linux guide](linux.md) with a disposable account. Verify read-only first contact, a real client call, explicit edit approval and credential removal. Use a temporary `CODEX_HOME` for Codex tests.

## Dedicated files on another site

Set `E2E_TARGETS_FILE`, `PENPOT_STORAGE_STATE` and upstream addresses in a private `.env`. The manifest is `{"base":"site URL","files":[{"id":"UUID A","name":"Headless acceptance A","url":"workspace URL A"},{"id":"UUID B","name":"Headless acceptance B","url":"workspace URL B"}]}`. Both files must exist. These tests make edits.

```bash
npm run build
node --env-file=.env --import tsx test/e2e.ts
node --env-file=.env --import tsx test/multi-client.ts
```

For an existing HTTP test gateway set `E2E_HTTP_URL` and `GATEWAY_TOKEN_FILE` to a private file containing the test credential. The default file is `.state/gateway-token` for manual deployments. Avoid using production credentials. To compare a browser with the development sidecar, set `PENPOT_MCP_DEV_SITE_HOST` to the trusted hostname alone before starting `compose.dev.yaml`.

## Cleanup

The suites remove their own shapes and pages. After the tests finish, stop only the test services. These commands preserve fixture volumes.

```bash
docker compose --env-file .env.example -f compose.dev.yaml down
docker compose --env-file .env.example -f test/compose.yaml --profile faults down
```

Coverage is limited to the exercised Plugin methods and fixtures. The setup test needs util-linux `script` to run a pseudo-terminal. It binds only to loopback using a temporary host-network configuration. Actual Codex CLI registration is tested separately. There has been no usability study with first-time users or automatic SSO/MFA validation.

## Private CA

The following isolated test creates a temporary HTTPS server and certificates. It checks the login, backend reader and real headless Chromium, including rejection of a mismatched hostname.

```bash
docker build -t pbm:ca-test .
docker run --rm --network none --user 1000:1000 --entrypoint node -v "$PWD/test/private-ca.mjs:/app/test/private-ca.mjs:ro" pbm:ca-test test/private-ca.mjs
```

## Unattended password login

On the isolated 2.20.0 fixture with the development sidecar, run `npm run test:auto-login` for unattended setup, real logout, session renewal and warm editor replacement. The test signs out only its own temporary login.
