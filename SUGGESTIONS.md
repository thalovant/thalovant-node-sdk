# Suggestions

## Stop `HubSession.run()` on a refused `ws://` link

- **Problem:** the refusal is a setting, and `run()` retries it for ever without a word (AUDIT.md, 2027-01-01). The Go SDK has the same gap.
- **Proposal:** an error class of its own under `ThalovantConnectionError` and a `LinkOutcome` that gives up at once, added to the shared link-keeping vectors first.
- **Impact:** small; every SDK.

## A browser key that no script can read

- **Problem:** the Noise handshake needs the raw private key (`src/noise.ts`), so a page has to keep it where a script can reach it.
- **Proposal:** a browser-only static key made with WebCrypto X25519, `extractable: false`, kept in IndexedDB, with the two static-key steps of the handshake made asynchronous. Fall back to the present storage where a browser has no X25519. Pages could then stay paired without `"persistent"`.
- **Impact:** medium; the handshake code and one more re-pairing for existing pages.

## Shared intercom vectors

- **Problem:** `intercom` has no conformance vectors; the text rule (NFC, 1-280, `<` `>`, control/bidi/format characters, lone surrogates), the do-not-disturb rule (valid IANA zone, `start != end`) and the problem-code to error-kind mapping are proved by each SDK's own tests, against five different Unicode and timezone databases.
- **Proposal:** an `intercom-vectors.json` in the Python reference (validation and error-kind cases), claimed by the capability.
- **Impact:** low effort; one more file for every consumer.

## Notice a hub that is gone, in a browser

- **Problem:** a page cannot send a WebSocket ping (`src/platform/browser.ts`). There a hub that vanishes without a close is found out when the next question goes unanswered. On Node the link pings since 0.13.17.
- **Proposal:** a message that every hub answers, which the platform contracts must name first.
- **Impact:** medium; browsers only.

## Follow the network in a browser that never goes offline

- **Problem:** a page sees a new network only through the `online` event (`onOnline`, `src/platform/browser.ts`). A laptop that goes straight from a cable to wifi may never be offline, and its dead link then stays until a question goes unanswered.
- **Proposal:** also listen to `navigator.connection`'s `change` event where a browser has it. It fires for more than a new network, so measure first how often it would replace a sound link.
- **Impact:** small; browsers only.

## 1. Shared vectors for `fields`

- **Problem:** every SDK reads the problem's `fields`, but no shared vector says what each must produce (AUDIT.md #1).
- **Proposal:** add cases to the Python reference's `api-error-vectors.json` (top-level `fields`, `fields` inside an object `detail`, a list with non-strings, none), record `fields` in each SDK's conformance output, and re-vendor here.
- **Impact:** medium; one behaviour proved the same way in every SDK.

## 2. A "wait until connected" helper

- **Problem:** after `updateBridge({ allowed })` a caller polls `getBridge()` until `status.reason` is `Connected`, or reads `TokenRejected` / `Unavailable`.
- **Proposal:** `waitForBridge(bridgeId, { timeoutMs })`, built like `waitForHubSkillOperation` in `src/control.ts`, resolving on `Connected` and rejecting on `TokenRejected`.
- **Impact:** low to medium; fewer hand-written loops in apps and the MCP server.

## 3. Chat apps on the documentation site

- **Problem:** the README carries the chat apps guide; the Node SDK page on docs.thalovant.com does not yet.
- **Proposal:** move the README section to the documentation site in the same release train and link it from the README.
- **Impact:** medium; one place to read it.

## 4. A lint step in CI

- **Problem:** CI type-checks but does not lint (AUDIT.md #6).
- **Proposal:** add a lint step (for example `tsc --noUnusedLocals --noUnusedParameters` or ESLint) to `.github/workflows/ci.yml`.
- **Impact:** low; catches unused code early.

## 5. Paging for the bridge list

- **Problem:** `GET /v1/bridges` answers at most 500 bridges and has no cursor (AUDIT.md #9).
- **Proposal:** once the API adds a cursor, follow it in `listBridges()` the way `listHubs()` takes `cursor`.
- **Impact:** low today; matters for platform administrators and large tenants.

## 6. Scrub secrets from the parsed error body as well

- **Status (2026-11-08):** done in 0.11.0: `apiError` and the device poll's pending, denied and expired problems (`deviceTokenOnce`, `pollDeviceToken`) all scrub the decoded body (`scrubbedJsonBody` in `src/control.ts`). Nothing is left to schedule.

- **Problem:** `redactSecretsInText` (`src/redact.ts`) replaces a secret's known spellings before `apiError` (`src/control.ts`) parses the body: the raw one, the `JSON.stringify` one, and the one with every non-ASCII character `\u`-escaped. Any other valid JSON spelling decodes the secret back into `problem` and the message (AUDIT.md, Open). That covers a `\u`-escaped ASCII character such as `\u0022`, `\/`, and non-ASCII escaped in some places only. The API does not write those spellings. Since 0.10.0, though, user-entered bridge secrets take this path.
- **Proposal:** after `JSON.parse`, walk the parsed value and replace each secret in every string, keys included, then build the message from that. Keep the text pass for a body that is not JSON. Add a case to `test/home-link.test.ts` whose JSON body spells a quote inside the secret as `\u0022`, and assert that the decoded secret is in neither `message` nor `problem`. Port it to the other SDKs in the same release train.
- **Impact:** low today. For a JSON body, the scrub then no longer depends on how the body is escaped. A body that is not JSON has no escapes to decode, so it keeps today's text pass: the raw spelling and the listed ones are scrubbed, and nothing else.

## 7. One error type for a cleartext token exchange, across the SDKs

- **Problem:** this SDK refuses a cleartext API URL with a `TypeError` (`assertSecureTokenExchange`, shared with `completeNativeSignIn()`); the Python reference raises `ThalovantAPIError` (AUDIT.md B2). No shared vector says which, so each port picks.
- **Proposal:** add a `sign_ins` case to the reference's `browser-login-vectors.json` for an API served on a non-loopback `http` URL, expecting a named outcome (for example `{"outcome": "refused"}`), and have each SDK map its own error to it. Changing this SDK's error type would be a breaking change for `completeNativeSignIn()` callers, so it waits for a major release or stays mapped.
- **Impact:** low; one behaviour proved the same way everywhere.

## 8. Browser sign-in on the documentation site

- **Problem:** the README carries the new "Sign in" section; the Node SDK page on docs.thalovant.com still describes password, device and token sign-in only.
- **Proposal:** move the section to the documentation site in the same release train (AGENTS.md asks for it), and link it from the README.
- **Impact:** medium; people find `interactiveLogin()` where they look first.

## 9. Drop the old reference digest after the Python merge

- **Problem:** `contracts/sdk-parity.json` acknowledges both `57c7e71f6456` and the candidate `49744ee385bf` so this change is green before and after thalovant-python-sdk#113 merges.
- **Proposal:** once Python's `main` carries `49744ee385bf`, remove `57c7e71f6456` from `reference_digests` in a follow-up, re-running `check-sdk-parity.py`. If #113 changes anything under `src/` or `contracts/conformance/` before it merges, the candidate moves: re-read it and re-run this suite first.
- **Impact:** low; keeps the acceptance honest about what was reviewed.

## 10. MCP's begin/poll tools on top of `browserLogin()`

- **Problem:** the MCP server turns browser sign-in into two tools (`thalovant_begin_browser_login`, `thalovant_poll_browser_login`), and this SDK offers one call that waits.
- **Proposal:** none needed in this SDK: the begin tool can call `browserLogin({ prompt, openBrowser, signal })`, answer the URL its `prompt` receives, and keep the pending promise per principal; the poll tool reads that promise's state, and `signal` cancels it. Only if MCP needs to survive a server restart mid sign-in would a stepwise API help, and a loopback port does not survive one anyway.
- **Impact:** informational for the MCP port.

## 11. Fall back from a listener that cannot start

- **Status (2026-11-08):** decided against in the final contract (Python #113, "Decided and not changed"): a listener that cannot start still raises, in `auto` too, because a silent device login would hide a broken loopback stack.

- **Problem:** in `auto`, a loopback port that cannot be bound (a sandbox without loopback, a seccomp profile) ends `interactiveLogin()` with that error, although nothing was shown yet and a device login would work (CodeRabbit #4 on #110). The reference does the same: its chooser falls back only on the configuration.
- **Proposal:** in the brief, count a listener that cannot start as "not usable" in `auto`, before anything is shown, with a `chooser` vector; then every SDK follows it.
- **Impact:** low; such machines are rare, and `{ method: "device" }` already works there.

## 12. A prompt for `interactiveLogin()`

- **Status (2026-11-08):** left out of the final contract (Python #113, "Decided and not changed"): one callback would carry a URL for one method and a code for the other, so it needs a design decision first. Callers that present the sign-in themselves use `browserLogin({ prompt })` or the device-login steps.

- **Problem:** the MCP server (thalovant-mcp#125) needs the URL or the device code to answer its begin tool, and `interactiveLogin()` takes no `prompt`, as the reference's `interactive_login` takes none; MCP reads the URL from `openUrl` and the device code from its own `fetch`.
- **Proposal:** add an optional `prompt` to the reference's `interactive_login` (and the brief's API table), receiving either the URL or the device grant with the method named, then port it. Adding it here alone would change an API shape the brief fixes.
- **Impact:** medium for MCP; none for the vectors.

## Make the persistence form of a secret an explicit call

- **Problem:** `JSON.stringify(identity)`, `JSON.stringify(apiToken)` and `JSON.stringify(deviceAuthorization)` keep their secrets (a documented way to store them) and `login()` returns the API's raw token record; one stray `JSON.stringify` in a log line prints a token.
- **Proposal:** make `toJSON()` redact and add an explicit `toPersistedJSON()` / `asObject({ includeSecrets: true })` for storage, in a minor release with a migration note.
- **Impact:** removes the last silent route to a printed secret; a breaking change for callers that store with `JSON.stringify`.

## Hub-side deduplication of questions by request id

- **Problem:** a question cut after its first byte cannot be resent safely, because the hub would run a second copy (a light switched twice, two timers).
- **Proposal:** the hub remembers the `request_id` of each utterance it dispatched for a minute and drops a repeat, and says so in its HELLO; only then may the SDKs resend a written question.
- **Impact:** medium effort, hub and all SDKs; closes the remaining case.

**Managed hub recovery.** Keep the late-answer and cancellation checks when changing request deadlines.

## Say the refusal from `ask()` and `query()` too

- **Problem:** a question written on a link the hub then refuses (an XX handshake with a key the hub did not pin) waits out its whole deadline and rejects with `ThalovantTimeoutError` ("Hub did not finish handling the utterance"), although the link closed with the hub's refusal a few milliseconds after the write. The fire-and-forget sends say the refusal since 0.13.14; a question does not (`askReserved` in `src/client.ts` watches the link only once the hub has queued the turn).
- **Proposal:** let `ask()` and `query()` hold the session's verdict as `publish` does (`SessionVerdict`, `src/transport-core.ts`) and reject with the refusal as soon as it is read, without waiting on an accepted link. The Python reference would need the same change, so that both say it alike.
- **Impact:** a wrong key is said in milliseconds, with the folders to look in, instead of a timeout after 12 s. No added wait.

## A link that counts only once the hub holds it

- **Problem:** `connect()`, `connectWithInfo()` and a `HubSession` link opened by a call (not by `run()`, which holds the settle window) report a link as up when this client has finished the handshake. `HubSession.connected` and `onStateChange(true)` can therefore say "up" for a link the hub closes a moment later.
- **Proposal:** an option on `connect()` (`{ confirmed: true }`) that waits for the session's verdict, used by `connectWithInfo()` and by `HubSession` before it reports a link up; no wait after KK or over HTTPS.
- **Impact:** small; costs 750 ms on a first-contact WebSocket link for callers that ask for it.
