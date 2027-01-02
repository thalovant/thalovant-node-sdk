# Maintenance report

## 2027-01-02 - Python reference 8fffb9096b07 recorded, no code change

Why: thalovant-python-sdk #145 refuses a redirect of a hub request on a session the caller passes in as well, so its reference moved from `9204bba5f275` to `8fffb9096b07`. The Python release waits until every SDK has recorded it. Nothing is needed here: this SDK already refuses a redirect wherever a request carries the access key or a token.

Limits first: a `fetch` the caller gives decides itself whether it honours `redirect: "error"`. No test here answers a WebSocket upgrade or a polling request with a redirect; `test/control-security.test.ts` covers the account API.

Checked at `main` a3955c08:

- Account API, sign-in and device login: one sender, `send` in `src/control.ts` (line 3252), asks for `redirect: "error"` on every request (line 3260), with the global `fetch` and with the `fetch` the caller gives.
- Hub link over HTTPS polling: `httpRequest` in `src/transport-core.ts` (line 661) asks for `redirect: "error"` (line 662). The caller cannot supply a client there.
- Hub link over WebSocket: `src/platform/node.ts` (line 93) opens the `ws` socket without options, and `ws` follows no redirect unless asked; a browser's WebSocket (`src/platform/browser.ts`, line 106) follows none. The caller cannot supply a socket.

Changed: `contracts/sdk-parity.json`, `QUICK_FACTS.md`. Verification: the sha256 of every evidence file was compared with the manifest, all equal. Not run: the parity checker, the build, the tests.

Transparency Report: AI model Claude Fable 5.2 (Claude Code). Actions: read the request paths, recorded the reference, wrote these notes. Oversight: task set by the owner; reviewed through the pull request.

## 2027-01-01 - `HubSession.run()` stops on a refused `ws://` address

Why: the change below left `run()` retrying the refusal for ever, silently. The address is configuration: no retry changes it. The Python, .NET and Swift SDKs stop on it too.

Changed: `src/errors.ts` (`ThalovantCleartextRefusedError`, with `host`), `src/transport-core.ts` (throws it), `src/session.ts` (`keepLink` rethrows it before the supervisor is asked, and does not wait out a retry an earlier refused dial left), `src/question.ts` (`worthWaitingFor`), four new tests in `test/cleartext-refusal.test.ts`, the notes, and the sha256 of these files in `contracts/sdk-parity.json`.

Not changed: how any other error is retried, `src/link-keeping.ts`, the shared vectors.

Verification: only the parity checker ran; it compares hashes. Not run: the build and every test, the new ones included. CI is the first run.

Transparency Report: AI model Claude Fable 5.2 and Claude Opus 5.6 (Claude Code). Actions: wrote the change, the tests and these notes, at the owner's request. Oversight: reviewed through the pull request.

## 2027-01-01 - No `ws://` to another machine, no lasting key in a web page; `getProfile()`

Why: a security and parity review found that the WebSocket link sent the access key over `ws://` to any host, that a web page kept its Noise private key in `localStorage`, and that the Python SDK's `get_profile` had no counterpart here.

Caveats first: nothing was compiled, type-checked or tested, so the code and its tests are unproven until CI runs. Two defaults break existing setups on purpose: a `ws://` hub on another machine is refused, and a web page has to pair again once its tab was closed. The release workflow would publish this as a patch version; whether two changed defaults fit a patch is the reviewer's decision.

Changed:

- `src/transport-core.ts`, `src/client.ts`: `allowCleartext`, the loopback rule, the refusal. A refused endpoint now leaves the transport's health at `error` with the reason; it stayed at `connecting`.
- `src/platform/browser.ts`, `node.ts`, `types.ts`, `src/noise-store.ts`: `setNoiseKeyPersistence`, `noiseKeyPersistence`, `NoiseKeyPersistence`, and the move out of `localStorage`.
- `src/control.ts`: `getProfile`, `AccountProfile`.
- `test/cleartext-refusal.test.ts` (10 tests then), `test/browser-noise-storage.test.ts` (12), `test/account-profile.test.ts` (5), all new.
- `contracts/sdk-parity.json`: new sha256 of the changed files wherever they are evidence; the three test files recorded under `runtime`, `identity` and `control`, with a sentence each. No reference digest added: the Python SDK's own change is recorded when it is published.
- `README.md`, `CHANGELOG.md`, `QUICK_FACTS.md`, `FAQ.md`, `AUDIT.md`, `SUGGESTIONS.md`.

Not changed: the version, the dependencies, what Node keeps on disk.

Verification:

- Run: `check-sdk-parity.py --consumer thalovant-node-sdk` with the Python SDK at `c2bbc97`. It compares hashes and says nothing about whether the tests pass. The contract asks for the suites to run before evidence is refreshed; here they did not, so CI has to make up for it before the merge.
- Not run: `npm ci`, `npm run build`, `npm test`, `npm pack --dry-run`, a real browser, a real hub.
- Read, not run: every existing test that opens a `ws://` link does so on loopback, so none should meet the refusal.

Transparency Report: AI model Claude Fable 5.2 and Claude Opus 5.6 (Claude Code). Actions: wrote the change, the tests and these notes, at the owner's request. Oversight: reviewed through the pull request.

## 2027-01-01 - Trusted publishing is the only way to publish

Why: the publish workflow still had a path that publishes with a stored token (security review of 2027-01-01, finding 9). The secret `NPM_TOKEN` was deleted on 2026-12-31; a release only worked because the missing secret read as empty and npm then used trusted publishing. The day someone stores a token again "to unblock a release", every build script in the job could read it.

Changed: `.github/workflows/publish.yml`: the `auth` choice, the "Publish with npm token" step and `registry-url` are gone (with `registry-url`, setup-node writes an auth-token line into `.npmrc` and npm prefers a token over trusted publishing). `.github/workflows/auto-release.yml` no longer asks for the token method.

Not changed: the trusted publisher on the registry (same workflow file and environment), the approval before the publish job.

Verification: the workflow parses (checked on a cluster pod). Not run: Actions is off in this repository since 2026-12-31; the first release is the real test.

Transparency Report: AI model Claude Fable 5.2 (Claude Code). Actions: removed the token path, wrote this entry. Oversight: pull request review.

## 2027-01-01 - The version commit is pushed by an app; main takes pull requests only

Why: since 2027-01-01 every default branch of the organisation refuses a direct push (rule "pull request required", after the intruder's pushes of 2026-12-31). Auto Release pushed its version commit to `main` with the workflow token, so every release would have stopped at that push.

Changed: `.github/workflows/auto-release.yml`, job `plan`. The commit is made as before and pushed with a GitHub App token (`actions/create-github-app-token`, pinned to a commit). The app's client id and key are the variable `VERSION_COMMIT_APP_CLIENT_ID` and the secret `VERSION_COMMIT_APP_PRIVATE_KEY` of the new environment `release-commit`, which hands them to runs on `main` only. The token is made only when there is a commit to push and is limited to this repository. The commit message ends with `[skip ci]`: an app's push starts workflows, the workflow token's did not, and the `release` job already tests that commit. The checkout no longer keeps the workflow token.

Not changed: what is released and when.

Verification: the workflow parses and its plan script compiles (checked on a cluster pod). Not run: Actions is off in this repository since 2026-12-31, and the environment has no key yet. The first release after both is the real test.

Transparency Report: AI model Claude Fable 5.2 (Claude Code). Actions: rewrote the push, wrote this entry. Oversight: the owner's decision of 2027-01-01 on who pushes the version commit; pull request review.

## 2026-12-26 - The WebSocket link pings its hub (Node)

Why: a hub that vanished while the computer stayed put was found out only by a question that failed. The Python, Rust and Kotlin SDKs already ping.

Changed: `src/platform/node.ts` (`PING_MS`, `keepAsking`), `test/ping.test.ts` (new). The times are those of the Python SDK (`WSS_HEARTBEAT_SECONDS`). No version change: the release workflow sets it on merge.

Verification, on loopback hubs with shortened times only: `npm run build`, the whole test suite, `check-sdk-parity.py --consumer thalovant-node-sdk`. The seven new tests pass 3 times in a row, and each part switched off (the ping, the give-up, what counts as heard, the turn for the answer) makes one fail. They caught one fault while this was written: listening before the link was open took the hub's first message.

Transparency Report: AI model Claude Opus 5.6 (Claude Code). Actions: wrote the change, the tests and these notes. Oversight: task set by the owner; no line-by-line human review.

## 2026-12-26 - Python reference ebc9e9832711 recorded, no code change

Why: the second review of thalovant-python-sdk #139 changed its session code, so its reference moved from `48d83eb3103d`, which was never released, to `ebc9e9832711`. The two changes are the close of an old link, which `close()` now cancels itself, and a handler that is unsubscribed while an old link still closes. Neither is needed here: `HubSession.drop` closes the bindings of a link before it lets go of it, and there is no close to cancel in JavaScript: each transport bounds its own.

Changed: `contracts/sdk-parity.json`, `QUICK_FACTS.md`. Verification: `check-sdk-parity.py --consumer thalovant-node-sdk` passes; no other test was run, for no code changed.

Transparency Report: AI model Claude Opus 5.6 (Claude Code). Actions: compared the two sessions, recorded the reference, wrote these notes. Oversight: task set by the owner; no line-by-line human review.

## 2026-12-26 - A session follows a sleep and a new network

Limits first: only while `HubSession.run()` runs; a sleep of less than 20 seconds is not seen; a real sleep, a real change of network, a real browser and a real hub were not tried.

Changed: `src/moves.ts` (new: `Moves`), `src/platform/node.ts` and `src/platform/browser.ts` (`ownAddresses`, `onOnline`, `timersHeldBack`; `node:dgram` is imported in the first one only), `src/session.ts` (`run`, `runWatching`, `keepLink`, `leaveBehind`, `pause`, `cleanup`, `close`), `src/link-keeping.ts` (`LinkSupervisor.moved`), `test/moves.test.ts` (new), `test/browser-smoke.test.ts`, `contracts/sdk-parity.json`. Ported from the Python SDK (`docs/follow-the-computer-porting.md` there). `reply()` already went beside a question, so it only has a test.

The parity record adds Python reference `48d83eb3103d`. No version change: the release workflow sets it on merge.

Verification, on a laptop with Node 22 and in-process fakes only: `npm test` (1238 tests: 1237 pass, 1 skipped), `npm pack --dry-run`, `npm audit`, `check-sdk-parity.py --consumer thalovant-node-sdk`. The new tests pass 10 times in a row, and 11 of them fail when a move is never told. A process with a session was frozen for 25 seconds, four times: a new link 0.8 s after it woke up, of which 0.75 s is the settle window. With the old connection gone silent behind a proxy, the new link was up 0.9 to 2.5 s after the move (six runs).

After the automated review: `src/session.ts` (`keepLink`, `drop`, `ensureOnce`, `reply`), `src/client.ts` (`publish`), `src/question.ts` (`markGivenUp`, `isGivenUp`), `src/transport-mqtt.ts` (`disconnect`), tests in `test/moves.test.ts` and `test/sent-means-accepted.test.ts`, and the notes: measured times instead of a promise, the hidden page, `finally` in the README example. What was fixed and what stays open is in `AUDIT.md`. Then `npm test`: 1244 tests, 1243 pass, 1 skipped. The two changed test files pass 10 times in a row. Of the six new tests, five fail on the code before; the sixth holds what `close()` already did. The freeze was not measured again.

After the second review: `ThalovantClient.hangUps`, with one test that fails without it. `npm test`: 1245 tests, 1244 pass, 1 skipped.

Transparency Report: AI model Claude Opus 5.6 (Claude Code). Actions: wrote the change, the tests and these notes. Oversight: task set by the owner; no line-by-line human review.

## 2026-12-25 - One question, one deadline

Before: a session question's `timeoutMs` did not count the wait for the session's other calls or the first dial; a question that had timed out behind another message was still written; the session closed a healthy link for it; and the 6 seconds a question may wait for a dropped link could be spent twice. Now one deadline covers the call, one window covers the recovery, and a question that is still queued when its time ends is never written and leaves the link up.

Changed: `src/question.ts` (`QuestionSend`, the unsent mark and the handed window, all internal), `src/client.ts` (`ask`, `askReserved`, `linkProof`), `src/session.ts` (`within`, `exclusive`, `linkForQuestion`, `dropWithin`, `close`), `src/transport-core.ts` (`sendHiveMessage`). New test `test/question-deadline.test.ts`, bound to `session` and `runtime` in `contracts/sdk-parity.json`. No exported type changes. `contracts/sdk-parity.json` records Python reference `6b71813d4c50` (thalovant-python-sdk #135). `CHANGELOG.md`, `README.md`, `FAQ.md`, `QUICK_FACTS.md`, `AUDIT.md`.

Added after the first automated review: a timeout below 50 ms is not started again by the client, an invalid one is always refused, and the limits of a custom transport and of a late close are written down. Then the redaction and port cases of thalovant-python-sdk #135 (`src/redact.ts`, `src/identity.ts`, `src/protocols.ts`), compared with its function on 60,000 random strings: no difference. After the second automated review: `onAbort` in `askReserved` withdraws the question itself (a `signal` that aborted three microtasks after the message before the question ended rejected `ask()`, and the question was written all the same), and `envVar` (`src/platform/`) reads a blank variable as not set.

Verification, in-process fakes only: the new file on 0.13.14: none of its 13 tests pass. With the change it passes, and so do the session, dropped-link, ask-deadline, home-link and client-lifecycle files. The full suite runs in CI. Not tried against a real hub or on a device.

Transparency Report: AI model Claude Opus 5.6 (Claude Code). Actions: judged ten open review comments against `main`, wrote the changes, the tests and these notes. Oversight: delegated task; CI and automated review on the PR; no line-by-line human review before the PR was opened.

## 2026-12-24 - A send that returns means the hub holds the session

Before: `emit()`, `reply()`, `sendUtterance()`, `sendAction()`, `sendCode()`, `propagate()`, `escalate()` and `broadcast()` on `ThalovantClient` (and the same sends on `ThalovantConversation` and `HubSession`) resolved once their frame was written. On a first-contact (XX) WebSocket link the hub answers the client's key only after the handshake, by keeping the link or closing it, so a send made right after `connect()` reported success on a link the hub was closing, and the message was lost without a word. `healthcheck()` said the link was up.

Now: each session carries a verdict (`SessionVerdict`, `src/transport-core.ts`). A send writes its frame once, at once, then waits for the verdict of the session it wrote on (`ThalovantClient.publish`, `src/client.ts`): no wait after KK or once the hub has sent anything; otherwise until the link has stayed open 750 ms after the handshake. A close with 1000, 1005 or 1008 before that rejects the send with `ThalovantClientKeyRejectedError` (after XX) or `ThalovantHubRefusedError`; any other close with `ThalovantConnectionError`. `checkHealth()` is new and waits the same way; `healthcheck()` stays synchronous and gains `confirmed`. HTTPS polling and MQTT do not wait. `intents()` and the other inventory calls send through `emit()`, so on a refused link they now reject with the refusal instead of timing out.

What a user sees: the first send on a first-contact WebSocket link takes up to 750 ms longer when the hub stays silent (measured from the end of the handshake, so a send made later waits less or not at all); sends on a refused link now reject instead of resolving.

Verification, on a laptop with Node 22, in-process fake hubs only:

- `test/sent-means-accepted.test.ts`: 63 tests, 63 pass.
- The same file against unfixed `main` (5dd9d00): 60 of 63 fail. 27 are the defect itself (the send returned where the client-key-rejected error is expected); `intents()` on a refused link timed out; the rest need `confirmed`, `checkHealth()` or the session verdict, which `main` does not have.
- Review round on the PR: the hooks that take the internal verdict type are now `@internal` too (the published typings named a type that is stripped from them), a signal that aborted during the write ends the wait, a refusal already read wins over the signal in `checkHealth()`, a `close()` made during the write ends the send at once, and the notes say what `intents()`, MQTT `confirmed` and `close()` really do. Five of the six tests added for it fail without those fixes; the sixth is the `intents()` case above.
- The 25 existing test files that touch the client, the transports or the session: 643 tests, 642 pass, 1 skipped, 0 fail.
- `contracts/sdk-parity.json` records Python reference `afabee10879a` (thalovant-python-sdk #134) next to `3d1da709c8ed`, binds the new test file to `runtime`, and carries the new hashes of the changed files.
- Not done: the full suite on Node 20 and 24 (left to CI), a production hub, a device, a real browser socket.

Transparency Report: AI model Claude Fable 5.2 (Claude Code). Actions: read the reference change, wrote the implementation, the tests and these notes, ran the checks above. Oversight: delegated task; CI and automated review on the PR; no line-by-line human review before the PR was opened.

## 2026-12-17: records Python reference 3518b4993cd9

Changed: `contracts/sdk-parity.json` only. In the Python SDK a connection attempt no longer holds the session's lock, so a redial that hangs blocks neither later questions nor `close()` (thalovant-python-sdk #131). Read, not reproduced: `HubSession.warm()` and `probe()` here run their dial inside `exclusive`, a later question's first `ensure()` joins an attempt that outlived an earlier question with no bound of its own, and `close()` queues on `exclusive`, so the same defect is probably present (`src/session.ts`). No code change in this entry; it is listed for a follow-up.

Verification: `check-sdk-parity.py --workspace` with all eight consumers; CI.

Transparency Report: AI model Claude Sonnet 5.5 (Claude Code). Actions: read the reference change and this SDK's session, appended the digest, this entry. Oversight: task set by the owner; CI; no line-by-line human review.

## 2026-12-17 - A question waits for a connection that dropped

Before: a question asked while the link was down for a second or two (a hub restart, a wifi roam), or whose link died before its first byte went out, failed at once and was lost. Now `ThalovantClient.ask()` (`src/client.ts`, `src/question.ts`) and `HubSession.ask()` (`src/session.ts`) wait for the link, at most 6 s, and send it then. Nothing is sent again once any byte of it may have been written: the hub does not deduplicate by request id, and a second copy could switch a light twice or set two timers.

Verification: `test/question-over-a-dropped-link.test.ts` cuts a real local connection (down for a while, dead before the first byte, dead after the question arrived, never back), plus the full test suite. `contracts/sdk-parity.json` records Python reference `74308d18b1bf` and the new evidence hashes. Not tried against a production hub or on a device.

Transparency Report: AI model Claude Sonnet 5.5 (Claude Code). Actions: implementation, tests and these notes. Oversight: task delegated by the owner; CI on the PR; no line-by-line human review before merge.

## 2026-12-15: records Python reference 1d789d9a59ea

Changed: `contracts/sdk-parity.json` only. Python now also reads `defaultPort` (thalovant-python-sdk #129); this SDK already defaults to 5679 and reads every spelling, so its behavior is unchanged.

Verification: `check-sdk-parity.py --release` over all eight consumers.

Transparency Report: AI model Claude Sonnet 5.5 (Claude Code). Actions: read the port default and aliases in this SDK, appended the digest. Oversight: decision confirmed by the owner; PR review and CI.

## 2026-12-15: records Python reference 1e106dbdbdbb

Changed: `contracts/sdk-parity.json` only (reference digest appended). The Python SDK now removes the password from `https:user:pw@host` (thalovant-python-sdk #128); this SDK's behavior is unchanged and was checked against the same form.

Verification: `check-sdk-parity.py --consumer thalovant-node-sdk` verifies against the Python branch of #128.

Transparency Report: AI model Claude Sonnet 5.5 (Claude Code). Actions: appended the digest after reading the Python change. Oversight: PR review and CI.


## 2026-12-15 - Records Python reference 2638e2de626f

thalovant-python-sdk#127 fixed `repr(ThalovantIdentity)` printing `user:password@` from `default_master` and `_redact_credentials` missing `https:/user:pw@host` and `https:\\user:pw@host`. Re-reviewed here: no leak of `default_master` userinfo in the identity's printed form; its URL redaction handles `https:/user:pw@host` and `https:\\user:pw@host`. No code changed; `contracts/sdk-parity.json` records the new reference digest so Python's release gate can pass.

Verification: `check-sdk-parity.py --workspace . --release` over all eight local consumers: "SDK parity reference and all consumers acceptance records verified". Tests of this SDK were not run for this change (no code touched).

Transparency Report: AI model Claude Sonnet 5.5 (Claude Code). Actions: read this SDK's identity printing and URL redaction, recorded the digest. Oversight: none yet; PR review pending, not merged by the agent.

## 2026-12-14 - Redaction by scheme, from the original text (0.13.10)

CodeRabbit on thalovant-rust-sdk #108 found two gaps in the shared redaction approach; this SDK had both. `redactUrlUserinfo()` (`src/redact.ts`) now finds the userinfo span with a scheme-aware authority (`userinfoSpan()`: a backslash is a boundary only for special schemes) and, for the retry without tabs and newlines, cuts from the original text instead of rewriting the URL. `new URL` stays as the last resort for spellings with no slash. Tests: `test/parity-0-14-2.test.ts`. `contracts/sdk-parity.json` carries the new hashes.

Verification: `npm test` passes (1122 tests, 1121 passed, 1 skipped); `check-sdk-parity.py --consumer thalovant-node-sdk` verifies.

Transparency Report: AI model Claude Sonnet 5.5; actions: wrote the change and its tests, updated the parity file and docs; oversight: PR review and CI.

## 2026-12-14 - Redaction reads the URL parser's lenient spellings (0.13.9)

CodeRabbit on #123 (https://github.com/thalovant/thalovant-node-sdk/pull/123#discussion_r4919945152): the new
raw-authority redaction returned unchanged the spellings `new URL` accepts without `//` (`https:/user:pw@host`,
backslashes, a tab inside the scheme), which the old URL-based redaction removed; `asObject(false)`, `String(identity)`
and `inspect(identity)` would have shown the password. `redactUrlUserinfo()` now falls back to `new URL` when the fast
path finds no userinfo, and removes username and password when the parser finds them. 0.13.8 was tagged with the gap while this fix was written: 0.13.9 carries the fix.

Verification: `npm run record-conformance`: 1122 tests, 1121 passed, 1 skipped (live interop), 0 failed, with a new test
for one slash, backslashes, a tab in the scheme, an upper-case scheme and a `wss:` port, plus unchanged controls.

### Transparency Report

- **AI Model**: Claude Opus 5.5 (`claude-opus-5-5`) in Claude Code.
- **Actions Taken**: wrote the fallback and its test after the porting agent stopped at its usage limit.
- **Oversight**: the owner asked to fix CodeRabbit findings; this one was verified against the code before the fix.

## 2026-12-14 - Python 0.14.2 ported: intercom error privacy, `detail` from `message`, redaction keeps the host (0.13.8; Python digest `1c4d9d53a07d`)

Ported thalovant-python-sdk 0.14.2 (its `docs/0.14.2-porting.md`, reference `98ab2609ccfd`) and the two follow-ups on Python main that moved the digest again (#124 and #126, `as_dict()` redaction; newest reference `1c4d9d53a07d`, Python main at 4c1bf61, which this repository now acknowledges in `contracts/sdk-parity.json`).

| Python change | In Node |
| :--- | :--- |
| 1. `detail` falls back to `message` | Needed. `problemFields()` in `src/errors.ts`. |
| 2. `fields`, re-vendored `api-error-vectors.json` | Needed: a top-level `fields` list wins even when empty (`problemFieldNames()`); vectors copied byte for byte from Python main, `test/api-error-vectors.test.ts` records `fields`, `contracts/conformance-results.json` regenerated. |
| 3. Intercom errors keep no `input` / `ctx` | Needed. `withoutMembers()` in `src/redact.ts`, applied by `apiError()` in `src/control.ts` for every `/v1/hubs/{id}/intercom` route. |
| 4. An unreachable API keeps no transport error | Already there (`send()` throws a fresh `ThalovantApiUnreachableError` with no cause); pinned by a test. |
| 5. Native sign-in compares the port | Already there (`origin()` in `src/native-auth.ts` uses `URL.host`); pinned by a test. |
| 6. `as_dict` without secrets | Partly there: `asObject()` stripped userinfo, but with `new URL()`. #124/#126 need the text cut: a value that did not parse (`:99999`, `@:8443`, an unclosed `[`) kept its password, and a scheme-less `//user:pw@host` was never touched. `redactUrlUserinfo()` rewritten; a third copy in `src/protocols.ts` removed. |

Tests: `test/parity-0-14-2.test.ts` (new, 9 tests) and the eight new shared cases. Two expectations in `test/sdk.test.ts` lose their trailing slash (`wss://hub.example.com`), the only visible change. Version 0.13.7 to 0.13.8 (`package.json`, `package-lock.json`, `src/version.ts`).

Verification: `npm ci`, `npm run record-conformance` (`tsc` build, then `node --test dist/test/*.test.js`): 1121 tests, 1120 passed, 1 skipped (the live interop test), 0 failed. `check-sdk-parity.py --workspace ... --consumer thalovant-node-sdk` against Python main (4c1bf61): verified. Not run against a live API; `npm pack --dry-run` is left to CI.

Transparency Report: AI model Claude Sonnet 5.5 (`claude-sonnet-5-5`); actions: read the porting note and the Python diffs of #122, #124 and #126, ported the three changes Node lacked, wrote the tests, regenerated the conformance record, refreshed only the parity hashes of the files this change touched, bumped the version, updated the docs; oversight: none yet, PR review pending.

## 2026-11-29 - An ask the hub finishes without speaking (0.13.4; Python digest `e1c20e173380`)

Ported thalovant-python-sdk#119 (its `docs/no-reply-porting.md`). `ThalovantNoReplyError extends ThalovantTimeoutError` (`src/errors.ts`) replaces the plain timeout at the two places that say "did not emit a speak reply" (`src/client.ts`): `ask()` when the hub's `ovos.utterance.handled` was accepted inside the deadline, and `query()` when `hive.query.complete` ended the collection. Both already separated a deadline from an end of turn, so the words of the plain timeout did not change. `HubSession` keeps its link on the new error (`src/session.ts`). The shared vectors are vendored as `test/no-reply-vectors.json`; all six cases run in `test/no-reply-vectors.test.ts`. The parity record holds the digests of Python main (`5a17762611ba`) and of the Python branch (`e1c20e173380`, at e66960a). The conversation state a handled turn carries was already recorded in the bus listener, before the error is thrown; a test now pins it. The `docs.thalovant.com` Node SDK page is not updated by this change.

Transparency Report: AI model Claude Sonnet 5.5; actions: ported the behaviour, wrote the tests, updated the docs, version and parity record; oversight: none yet, review pending.

## 2026-11-15 - A create result printed its credentials (0.13.2)

Installed `@thalovant/sdk` 0.13.1 from npm and ran the connector flow against a local mock: `JSON.stringify(result)` and `util.inspect(result)` of `createClientIdentity()` printed `identity.accessKey`, `identity.password` and the raw `client.initial_identify` / `client.spec` secrets (`src/control.ts`, the object literal returned by `createClientIdentity`; only `ThalovantIdentity` itself had an inspect hook, and its `JSON.stringify` keeps the values for persistence). Fix: `withRedactedDisplay()` adds non-enumerable `toJSON`, `toString` and `util.inspect.custom` to the result (backed by `asObject()`); `beginNativeSignIn()` (`src/native-auth.ts`) hides `verifier` and `state` from inspect and `String()`. `contracts/sdk-parity.json` has the new hashes for `src/control.ts`, `src/native-auth.ts` and the test file; the parity check passes. `VERSION`/`src/version.ts` are bumped by the Auto Release workflow (0.13.2).

Verification: `npm test` (tsc build + `node --test`) 1089 tests, 1088 passed, 0 failed, 1 skipped; two are new (`test/connector-connections.test.ts`); `check-sdk-parity.py --consumer thalovant-node-sdk` verified. Not verified against a live API.

Transparency Report: AI model Claude Sonnet 5.5; actions: reproduced the leak from the registry package, wrote `withRedactedDisplay`, the sign-in hook, tests and docs; oversight: PR review and CI only.

## 2026-11-14 - Home bridges and link rules (0.13.0; Python digest `8687c8429e28`)

Ported `connector-connections` from thalovant-python-sdk 0.13.0: `CONNECTION_TYPE_CONNECTOR`, replay detection in `createClientIdentity()` (`ThalovantCredentialsNotReplayedError`), `serves`/`servesWarning`/`replayed` on `BootstrapIdentityResult`, six typed errors mapped in `apiError()` by status and code, and the `ConnectionProblemCode` constants (`src/control.ts`, `src/errors.ts`). Depends on thalovant-api #521 (not deployed); additive and safe against the old API. Version 0.12.0 to 0.13.0 (`package.json`, `package-lock.json`, `src/version.ts`). Tests: `test/connector-connections.test.ts` (19). Verification: `npm ci`, `npm test` 1085 tests, 1084 passed, 1 skipped, 0 failed (before: 1066); parity checker run against the Python worktree.

Transparency Report: AI model Claude Sonnet 5.5; actions: ported the capability, wrote the tests, refreshed the parity record; oversight: none yet, review pending.

## 2026-11-12 - Intercom review fixes, round 2 (CodeRabbit PR 112; Python digest `a0722fec2c54`)

**Code** (`src/control.ts`): `announce({ wait: true })` now races each status read against the bounded signal (`raceAbort`), so an injected `fetch`, or an answer body, that ignores the abort signal no longer holds the wait past `waitTimeoutMs`; the caller's own `signal` still rejects with `AbortError`. `apiError` maps an intercom code before the generic 403 "Insufficient scopes" refusal, so `urgent_scope_required` is `ThalovantUrgentScopeRequiredError` (still a `ThalovantAuthError`). **Docs**: `QUICK_FACTS.md` names `test/intercom.test.ts`; the README example picks a speaker with `can_play`; the FAQ and README say to create the idempotency key before the first call and reuse that exact key (without `wait`, which makes no status read); the constant-key paragraph names both outcomes (same request replays, changed request is a 409); `IntercomProblemCode`, `ThalovantTooManyTargetsError` and `ThalovantHubUnreachableError` say what really happens (unlisted codes follow the status mappings; naming the same room or group does not help; a `failed` record is not proof nothing was spoken); `cancelAnnouncement` is documented as open to the owner, a manager, a plain member, an administrator and an impersonated session (`thalovant-api` `app/routes/intercom.py` `cancel_announcement` uses `_load_hub` only); a `dnd` update replaces the whole setting. **One suggestion declined**: the review asked to remove "`intercom:send` implies `intercom:read`", but the API grants it (`thalovant-api` `app/auth/utils.py:232` `expand_granted_scopes`, applied to every token at `app/auth/deps.py:236`; `CONSOLE_API_NOTES.md` 9.1), so the opposite statements ("`wait` needs `intercom:read` as well", "a send-only token fails the first poll") were the defect and were removed everywhere in this repo. **Declined**: redacting the sent text from API error messages (the API never echoes it: `thalovant-api` `app/middleware/errors.py` `NO_ECHO_FRAGMENT` strips `input` and `ctx` from every 422 under `/intercom/`, and a redaction of a short text would also rewrite the `code` the typed errors are read from).

Tests: `test/intercom.test.ts` gains four (a fetch that never settles, an answer body that never ends, the caller's abort with such a fetch, and the urgent-scope precedence); the first three hang without the change. Verification: `npm test` (`tsc` build, then `node --test`), 1066 tests, 1065 passed, 1 skipped (the live interop test), 0 failed; 91 in `test/intercom.test.ts`, four of them new; `scripts/check-sdk-parity.py` against the Python reference (digest `a0722fec2c54`).

Transparency Report: AI model Claude Sonnet 5.5; actions: fixed the review findings, verified the scope and cancel rules against the API source, added tests, refreshed the parity record; oversight: none yet, review pending.

## 2026-11-11 - Intercom final API (platform security review; Python digest `69badc4fb072`)

Ported the Python reference's final-API round (`thalovant-python-sdk` `feature/intercom-v1`, `docs/intercom-porting.md`). **Models** (`src/intercom.ts`): `IntercomSpeaker.kind`, `can_play`, `policy_synced`; `IntercomSpeakerList.policy_synced`, `unavailable_reason` (now also `platform`); `IntercomDelivery.detail`; `Announcement.replayed`. **Scope** `intercom:urgent` is documented everywhere the scopes are listed, with constants (`INTERCOM_READ_SCOPE`...). **Errors** (`src/errors.ts`, `INTERCOM_ERROR_KINDS` in `src/control.ts`): `IntercomProblemCode` and a typed error for each of the twelve new codes, `ThalovantNotCancellableError.announcementStatus`; the code decides the kind whatever the status, with the same relationships as Python (urgent-scope is an auth error, urgent-busy a rate-limit error, unavailable and platform kinds of disabled). **Validation**: `announcementText()` is the API's rule (NFC, trimmed the way Python's `str.strip` trims so the API and the SDK agree on edge characters, 1-280 code points, `<` `>`, Cc/Cf/Cs/Co/Zl/Zp except the joiners); `dndBody()` needs a valid IANA timezone (`Intl`, spelt in the database's case, shape for an offset) and `start !== end`; unknown keys are refused in `speakerUpdateBody`, `dnd` and `quiet_hours`; target lists are capped at 50 names of 64 characters; `lang`; `idempotencyKey()` (128 printable ASCII). **`announce`** reads `Idempotency-Replayed` through the new `requestWithHeaders` and keeps `replayed` after `wait`.

Verification: `npm test` (`tsc` build, then `node --test`), 1062 tests, 1061 passed, 1 skipped (the live interop test), 0 failed; 43 of them are new in `test/intercom.test.ts` (87 tests there). One earlier run, under heavy machine load, failed a timing test in `test/home-link.test.ts` that passes alone and in the clean run. `scripts/check-sdk-parity.py --workspace /tmp/ic-work --consumer thalovant-node-sdk` verifies against the Python digest; the `intercom` evidence and the other capabilities' hashes for `src/control.ts` and `src/errors.ts` are refreshed (both changed additively).

Not verified against a live API: the loopback fake API is built from the producer's notes and the API source.

Transparency Report: AI model Claude Sonnet 5.5; actions: ported the final API to the Node SDK (code, tests, docs, parity record); oversight: none yet, review pending.

## 2026-11-11 - Intercom amendment 2 (client-side security review, contract section J)

Added `cancelAnnouncement(hubId, announcementId, signal?)` (`POST .../announcements/{id}/cancel`), the optional `Announcement.hub_confirmed`, the `cancelled` status, `ThalovantNotCancellableError` (409 `not_cancellable`) and `ThalovantHubUnreachableError.announcementId` (`src/errors.ts`). `intercomId()` (`src/intercom.ts`) refuses `.`, `..`, empty ids and ids holding `/`, `?`, `#`, a backslash or a control character before any request, for hub, client and announcement ids; `intercomPath` and `intercomSegment` (`src/control.ts`) use it (review L1). The SDK sets no request timeout, so the announce timeout item needs no code; the docs say to give a `signal` at least 20 s (review M2). Docs: every example uses a fresh `crypto.randomUUID()` key; README, FAQ and QUICK_FACTS say that the same key replays the stored result and never re-sends, that a replayed `failed` stays `failed`, that a deliberate second send needs a new key, and to read the announcement after a 502 (review H3); the wording no longer says "nothing listens" or "stops every announcement at once" (J7). Tests (`test/intercom.test.ts`): cancel route/body/scope/409, `hub_confirmed`, 502 `announcementId`, unsafe ids on every call, a replayed failed announcement, and two doc guards. Verification: `npm test`, `scripts/check-sdk-parity.py --consumer thalovant-node-sdk`. Not done (not in section J): L4 for Node (a plain options object), L5, L6, a `replayed` flag (`SUGGESTIONS.md`, `AUDIT.md`).

Transparency Report: AI model Claude Sonnet 5.5; actions: implemented contract section J for the Node SDK (code, tests, docs, parity record); oversight: none yet, review pending.

## 2026-11-11 - Intercom review fixes (CodeRabbit, PR 112; Python digest `66bfb1ac5879`)

`announce({ wait: true })` validates `waitTimeoutMs` and `pollIntervalMs` (finite numbers; `waitTimeoutMs` not negative) before the POST; its sleep is `sleepAtLeast` on `options.signal` (abortable, re-armed on the monotonic clock) and each status read runs under `boundedSignal` for what is left of the wait, with no read once the sleep used the deadline; a read cut by the deadline returns the latest `sending` answer, a caller abort rejects with `AbortError`. A target list must be an array (a bare string is a `TypeError`, not split), and `dnd.enabled` must be a boolean (missing or invalid is a `TypeError`; the API replaces the whole DND object and stores a missing `enabled` as false). The package root now exports the intercom models and limits explicitly (the helpers `announceBody`, `speakerUpdateBody`, `intercomSettingsBody` and the readers are no longer exported; `test/intercom.test.ts` imports them from `src/intercom.js`). Docs: `wait` needs `intercom:read` too and a poll can fail after the POST (reuse the idempotency key), 402 is listed with 403 `plan_limit`, and the 502 `hub_unreachable` doc no longer says a retry is safe. Not changed: the reader's lenient booleans (`plan_allowed` absent reads as false), see AUDIT. Verification: `npm test`, `tsc`, parity check against the Python reference.

Transparency Report: AI model Claude Sonnet 5.5; actions: fixed the review findings, added tests, refreshed the parity record; oversight: none yet, review pending.

## 2026-11-11 - Intercom (0.12.0)

Ported the `intercom` capability from thalovant-python-sdk 0.12.0 (digest `690784dbb9af`, since moved to `66bfb1ac5879`): `src/intercom.ts`, seven `ThalovantControlPlane` methods, three errors, `test/intercom.test.ts` (loopback fake API), parity record, README, QUICK_FACTS, FAQ, AUDIT, CHANGELOG. Evidence hashes of `src/control.ts` and `src/errors.ts` were refreshed for the other capabilities after `npm test` passed: the change to both is additive.

Transparency Report: AI model Claude Sonnet 5.5; actions: wrote the module, methods, tests, docs and parity record from the contract and the Python reference; oversight: none yet, review pending.

## 2026-11-08 — CodeRabbit's third review of #110 (10 threads)

Nine fixed (one major, M7), one replied to as the cross-SDK contract (M6). The browser-login conformance record is unchanged and equal to the reference's (Python 39e31d8, 119 cases).

| Thread | Finding | Outcome |
| :--- | :--- | :--- |
| M0 | AUDIT: move the fixed spelling limitation out of Open; correct B10 | Fixed: the entry is under Fixed, the JSON path and the text fallback told apart; B10 says the device poll's problems use the decoded scrub too. |
| M1 | CHANGELOG: qualify the drain's guarantee | Fixed: a browser that keeps sending past 2 s / 1 MiB can still see a reset. |
| M2 | Cancel the active reader on timeout | Fixed: the body is read through a reader the bound can cancel (`readAnswer`); a late answer whose body is still free is cancelled. Test: the stream's `cancel` runs. |
| M3 | Skip the opener after cancellation | Fixed: the queued opener checks the signal when it runs. Test: a prompt that aborts opens nothing. |
| M4 | Abortable device-token polling | Fixed: with a signal, the authorize request and every poll (request and body) end on a cancel, and a token that answers after it is not kept. `loginWithBrowser()` is unchanged. Test: a poll whose fetch ignores the signal and answers late. |
| M5 | One pass over overlapping secrets in a text error | Fixed: a text body is scrubbed once, over every secret and its JSON spellings (`secretSpellings`). Test: a code that overlaps the verifier's start. |
| M6 | Reject browser-blocked ports | Replied: the final contract names the unusable ports (0 and above 65535); the reference accepts 6000, so refusing it would make `auto` choose differently. Reported to the lead. |
| M7 | Quadratic marker scan (major) | Fixed: markers are found by binary search. Test: 100,000 markers and a one-character code, under 2 s. |
| M8 | Secrets that extend beyond a marker | Fixed: only a match wholly inside a marker is skipped; one that reaches into a marker takes the marker with it. Tested. |
| M9 | SUGGESTIONS: device-poll status | Fixed: #6 is done, nothing left to schedule. |

Verification: `npm test` 975 tests, 974 passed, 1 skipped; `test/browser-login.test.ts` 77 passed; `npm run record-conformance` unchanged; `check-sdk-parity.py --consumer thalovant-node-sdk` verified against Python 39e31d8 and `main`; strict `tsc` clean on the changed files.

Transparency Report: Claude Opus 5.5 (`claude-opus-5-5`), directed by the release lead, made these fixes and tests, refreshed only the changed files' evidence after the suite passed, and answered the threads. No human review yet; unmerged.

## 2026-11-08 — CodeRabbit's second review of #110 (12 threads)

All twelve fixed, two of them major (N2, N6); none asked for a change to the cross-SDK contract (Python #113 at 39e31d8). The browser-login conformance record is unchanged and still equal to the reference's.

| Thread | Finding | Outcome |
| :--- | :--- | :--- |
| N0 | README: distinguish device codes from browser sign-in links | Fixed (docs): the guarantee covers a browser sign-in link and the code it brings back; a device code approved anywhere signs the program in. README and FAQ. |
| N1 | README: qualify when the browser opens | Fixed (docs): `prompt` does not open anything with `openBrowser: false`; the sign-in then waits for the URL or `timeoutMs`. |
| N2 | Enforce the request deadline independently of fetch (major) | Fixed: `signInRequest()` races the request and the body read against the bound; a late answer's body is cancelled. Tests: a `fetch` that never settles (configuration, and auto falls back), and a body that never ends (the sign-in fails at the bound, the tab says so, the port closes). |
| N3 | Scrub short codes in `completeNativeSignIn()` errors | Fixed: `request()` takes the scrub mode, and `completeNativeSignIn()` uses `everywhere`. Test with `ab1` echoed as `cab1n`. |
| N4 | Redact numeric echoes before precision is lost | Fixed: `redactSecretsInJsonNumbers()` replaces a number token that spells a secret in the JSON text before parsing, leaving strings and escapes as written. Tests: a 20-digit code echoed as a number; the pass reads numbers only. |
| N5 | Scrub decoded device-token errors | Fixed: the pending, denied and expired problems come from the decoded scrub; the kind is read from the body as sent. Test: all three, through `pollDeviceLogin()` and the loop behind `loginWithBrowser()`. The device-login vectors record unchanged results. |
| N6 | Observe the opener promise on cancellation (major) | Fixed: `untilAborted()` attaches a handler before anything else. Test: an opener that aborts the sign-in and rejects; no unhandled rejection. |
| N7 | No body for an oversized HEAD | Fixed: the two 400 paths read `HEAD` from the buffered head (`isHead`). Tests: a head over 16 KiB, and one with no request line. |
| N8 | Wait for the accepted connection to drain | Fixed: the accepted answer resolves after its drain, and `close()` waits for it within its 1-second grace, as the reference waits for the accepted task. Test: a browser still sending when the sign-in ends gets its page without a reset. |
| N9 | Redact secrets that begin with the marker | Fixed: only an occurrence that starts inside an existing marker is skipped. Test, and through `completeNativeSignIn()`. |
| N10 | Redact overlapping secret matches | Fixed: every occurrence of every secret is found in the text as given, and overlapping ones are replaced by one marker. Test, and through `completeNativeSignIn()`. |
| N11 | Deeply nested JSON errors | Fixed: the decoded scrub stops at 64 levels (`MAX_REDACTED_JSON_DEPTH`, deeper becomes `[redacted]`), always, so neither it nor `JSON.stringify` overflows; the error keeps its status. Test: 100,000 levels, with and without secrets. |

### Verification

| Command | Result |
| :--- | :--- |
| `npm test` | 970 tests: 969 passed, 1 skipped (live interop), 0 failed |
| `node --test dist/test/browser-login.test.js` | 72 passed |
| `npm run record-conformance` | unchanged; `browser-login-vectors.json` equal to the reference's at 39e31d8 (119 cases) |
| `check-sdk-parity.py --consumer thalovant-node-sdk` against Python 39e31d8 and Python `main` | both verified |
| `tsc --noEmit --noUnusedLocals --noUnusedParameters` | nothing in the changed files |

### Transparency Report

- **AI Model:** Claude Opus 5.5 (`claude-opus-5-5`), a Claude Code agent directed by the release lead.
- **Actions Taken:** Fixed the twelve threads in `src/control.ts`, `src/redact.ts`, `src/loopback.ts`, README and FAQ, with regression tests in `test/browser-login.test.ts`; re-recorded conformance; refreshed only the changed files' evidence hashes after the suite passed; replied on and resolved each thread.
- **Oversight:** No human review yet; the PR stays unmerged for the lead.

## 2026-11-08 — Browser sign-in on the final contract (Python #113 at 39e31d8)

The producer's final head is 39e31d8, reference digest `6dfb3bb31ac7590591febef1c4d8372984ca6cdad4700381f869db30c38452df`. `test/browser-login-vectors.json` is re-vendored from it byte for byte (sha256 `b0c73f808c4f26328c27dd4d04eebfbbc3e7c0c81b8d63a666f63737d0259e73`, 119 cases). `contracts/sdk-parity.json` keeps `57c7e71f6456` and replaces the interim `49744ee385bf` with `6dfb3bb31ac7`; the interims 49744ee, 50af673, 0bb293e and 1374f68 were never published.

| # | Change | Here | Tests |
| :--- | :--- | :--- | :--- |
| 1 | No control-plane request leaves the API's origin (scheme, host, port); refused with no status | `send()` resolves the path against the API's URL and refuses a different origin ("Refusing a request off the Thalovant API's origin."). The rewrite of a scheme-like path into a path, from the review round, is removed: the contract refuses it. | vector `sign_ins/a token endpoint that would leave the API is refused before anything is opened`; "no request leaves the API's origin" (the reference's four paths, through `request()` and a body-carrying `send()`, a token on the plane, nothing reaching either server); "the exchange never leaves the API's origin, even past the configuration's own check" |
| 2 | `token_endpoint`: no colon anywhere; every `%` followed by two hex digits | `usableTokenEndpoint()` in `src/native-auth.ts` | the five `config/a token endpoint ...` vectors; extra cases in "a token endpoint that is not a path on the API ..." (`/v1/a:b`, `/v1/%7`, `/v1/%7G`, `/v1/%`, `/v1/%2Fx/%74oken` usable) |
| 3 | `authorization_endpoint` must be openable: port 0 or above 65535; a real host | `realHost()` in `src/native-auth.ts`: a bracketed host must be IPv6 (checked by WHATWG `URL`), a dotted quad is IPv4 (0-255, no leading zero), a numeric last label that is not IPv4 is refused, otherwise ASCII labels `[a-z0-9]` with inner hyphens of 1-63, at most 253 characters | the nine `config/` dashboard vectors; extra cases (leading or trailing hyphen, trailing dot, `1.2.3`, `01.2.3.4`, `[1.2.3.4]`, a 64-character label, 257 characters, `_`; usable: `[2001:db8::1]`, `xn--`, a 63-character label, `localhost`) |
| 4 | Callback `error` keeps only RFC 6749's seven codes | `OAUTH_ERRORS` and `classifyRequest()` in `src/loopback.ts`; `signInThroughBrowser()` repeats `callback.error` only | the three new `callbacks/` vectors and `sign_ins/an error that repeats the state never reaches the error` |
| 5 | Only a missing device name gets the default | `deviceName ?? defaultDeviceName()` in both calls; the chooser's device login gets the empty name, and sends no `client_name` | `sign_ins/an empty device name keeps the hostname off the consent page`, `chooser/an empty device name is not sent to a device login either`; "only a missing device name gets the default" (`undefined`, `null`, `""`) |
| 6 | The accepted tab waits until the sign-in ends | `answerAccepted()` awaits `finish()` with no deadline; `answerTimeoutMs` and `ANSWER_TIMEOUT_MS` removed; `close()` answers a waiting tab | "the accepted tab waits as long as the sign-in takes", "closing the listener answers a tab that is still waiting" (mirroring the reference's two tests) |
| 7 | A `HEAD` answer has headers and no body | `responseBytes(status, text, { head })`; `serve()` passes it for a `HEAD` | "a HEAD request gets the headers and no body" (404, the page headers, a positive `Content-Length`, no body) |
| 8 | Redact the exchange's answer before formatting; one pass, longest first, never inside `[redacted]`; a fresh error | `apiError(..., { everywhere: true })` for the exchange: a JSON answer is scrubbed once parsed (`redactSecretsInJson`), text otherwise, every occurrence of the code, the verifier and the state however short, before the bounded message is built; `redactSecretsInString` is a single pass that skips `[redacted]`. The error is built new from the scrubbed answer, and a transport failure is a fresh `ThalovantApiUnreachableError` with no cause | "a message cut to length keeps no part of a secret" (the verifier straddling the 160-character cut), "scrubbing is one pass, longest first, and leaves its marker alone" (the reference's cases), "a transport failure during the exchange carries nothing of the request" |
| 9 | Drain before closing every answered connection | after the head, reading pauses; `reply()` shuts the write side (`end()`), then `drain()` reads and drops for at most 2 s and 1 MiB and closes | "an early answer is not lost to a reset" (a 600 KB head and a 600 KB unread body, sent while reading: the 400 or 404 arrives whole and no ECONNRESET), "draining a connection is bounded" (a client that never closes; the connection is gone after the bound) |
| 10 | Wording: a link or code sent to someone on another computer delivers nothing to the sender | README, FAQ, CHANGELOG, and the comments in `src/native-auth.ts` and `src/control.ts`; nothing says "cannot be relayed" any more | documentation |

The exchange is sent once: `send()` makes one `fetch`, nothing loops around it, and "the exchange is sent once, never retried, even when its connection resets" counts one POST against a token endpoint that resets the connection. The vectors' scripted API also refuses a second exchange in every case.

### Verification

| Command | Result |
| :--- | :--- |
| `npm test` | 958 tests: 957 passed, 1 skipped (live interop), 0 failed |
| `node --test dist/test/browser-login-vectors.test.js` | 149 passed: the 119 cases, the 27 callbacks through a real listener, 3 checks of the file |
| `npm run record-conformance` | 958 tests, 957 passed; `browser-login-vectors.json` recorded with 119 cases, each equal to the reference's at 39e31d8; the 98 earlier cases record what they did before; every other vector unchanged |
| `check-sdk-parity.py --consumer thalovant-node-sdk` from Python 39e31d8, and from Python `main` (44b6e2b) | both verified; the only note is, against `main`, the capability being ahead of it |
| `tsc --noEmit --noUnusedLocals --noUnusedParameters` | nothing in the changed files |

### Transparency Report

- **AI Model:** Claude Opus 5.5 (`claude-opus-5-5`), a Claude Code agent directed by the release lead.
- **Actions Taken:** Cloned Python 39e31d8 on its own; read the brief's change table, the final `native_auth.py`, `_loopback.py` and `control.py` and the unit tests it names; ported the ten changes to `src/native-auth.ts`, `src/loopback.ts`, `src/loopback.browser.ts`, `src/control.ts` and `src/redact.ts`; mirrored the named Python tests in `test/browser-login.test.ts`; re-vendored the vectors; re-recorded conformance; refreshed only the changed files' evidence hashes after the suite passed; updated the documentation and these records.
- **Oversight:** No human review yet; the PR stays unmerged for the lead.

## 2026-11-08 — CodeRabbit review of #110 (browser sign-in)

All 14 threads answered. Eleven are fixed with tests, and one (#11) is fixed inside the contract. Two are replied to, because the reference's contract decides them. The reference digests are left as they were (`57c7e71f6456`, `49744ee385bf`); the Python producer is reworking #113, and the lead sends the final digest.

| # | Thread | Outcome |
| :--- | :--- | :--- |
| 0 | Redact decoded JSON | Fixed: a JSON error body is scrubbed once parsed, every string and key, and numbers (`redactSecretsInJson`, `src/redact.ts`). Doing so exposed AUDIT.md B10, a text pass cutting a `\u` escape in two; fixed too. |
| 1 | Document `openUrl` as a callback | Fixed: README states the function type; `browserLogin()` and `interactiveLogin()` refuse a non-function `prompt` or `openUrl` with a `TypeError`. |
| 2 | Validate the device login timeout | Fixed: `interactiveLogin()` refuses a `NaN` or negative `timeoutMs` for either method before sending anything. `loginWithBrowser()` is unchanged. |
| 3 | Abortable opener wait | Fixed: with a `signal`, the device login's opener wait ends on abort with an `AbortError`; without one, `loginWithBrowser()` waits for its opener as before. |
| 4 | Fall back when the listener cannot start | Replied: the brief's chooser falls back only on the browser rule and the configuration, and the reference raises the bind error too. SUGGESTIONS.md #11. |
| 5 | Fall back when the configuration body breaks | Fixed: a broken-off answer is a `ThalovantApiUnreachableError`; `auto` falls back, a forced browser raises it, a cancel stays an `AbortError`. |
| 6 | Keep an explicitly empty device name | Replied: the published reference treats `""` as none (`device_name or default_device_name()`); the pending #113 changes that, and it is ported with the final vectors (AUDIT.md B9). |
| 7 | Check cancellation before presenting | Fixed: checked again after the port is bound and the challenge made. |
| 8 | Keep the state out of callback errors | Fixed: an `error` carrying the state is not repeated. The pending reference keeps only RFC 6749 codes; ported with the final vectors (B9). |
| 9 | Redact short codes | Fixed: a secret under 8 characters is replaced where it stands alone (no letter or digit beside it). |
| 10 | Keep a leading BOM | Fixed: `TextDecoder` with `ignoreBOM: true`, as Python's decode keeps U+FEFF. |
| 11 | Do not report failure while the exchange is pending | Fixed within the published contract: the configuration request and the exchange are bounded at 10 s, the reference's request timeout, so the exchange ends before the tab's 60 s bound. The pending reference drops that bound (B9). |
| 12 | Reject port 0 | Fixed: unusable, as the brief's "a port no browser can open". The reference accepts it; reported (B8). |
| 13 | Keep the token exchange on the API origin (major) | Fixed in `send()`: a scheme-like first segment stays a path segment, and a request off the API's origin is refused. The reference shares the bug (`urljoin(api_url, path.lstrip("/"))`); its pending fix refuses a colon in `token_endpoint`, ported with the final vectors (B9). |

### Verification

| Command | Result |
| :--- | :--- |
| `npm test` | 920 tests: 919 passed, 1 skipped (live interop), 0 failed |
| `node --test dist/test/browser-login.test.js` | 46 passed (33 before, plus the regressions for the fixes above) |
| `npm run record-conformance` | 920 tests, 919 passed, 1 skipped; `contracts/conformance-results.json` unchanged (all 98 browser-login digests still equal to the reference's) |
| `check-sdk-parity.py --consumer thalovant-node-sdk` against Python `main` (44b6e2b) and against an archive of #113's head e3999cb | both verified; the one note is the capability being ahead of `main` |
| `tsc --noEmit --noUnusedLocals --noUnusedParameters` | nothing in the changed files |
| `GET https://api.thalovant.com/v1/auth/native/config` through `nativeSignInConfig()` | usable: `https://dash.thalovant.com/authorize`, `/v1/auth/native/token`, `thalovant-sdk`; no sign-in was attempted |

### Transparency Report

- **AI Model:** Claude Opus 5.5 (`claude-opus-5-5`), a Claude Code agent directed by the release lead.
- **Actions Taken:** Read the 14 threads; fixed eleven, and #11 within the contract, in `src/control.ts`, `src/redact.ts`, `src/loopback.ts`, `src/native-auth.ts` and README, with tests in `test/browser-login.test.ts` and `test/browser-smoke.test.ts`; replied to #4 and #6; refreshed only the changed files' evidence hashes after the suite passed; read the producer's unpublished #113 work (read-only) to keep the fixes compatible with where the contract is going.
- **Oversight:** No human review yet; the PR stays unmerged for the lead.

## 2026-11-08 — Browser sign-in (0.11.0)

Ports browser sign-in from the Python reference (thalovant-python-sdk#113, commit e3999cb, reference digest `49744ee385bf`) as a consumer of the `browser-login` capability, following its porting brief (`docs/browser-login-porting.md` there).

### What changed

- `src/control.ts`: `browserLogin()` and `interactiveLogin()` on `ThalovantControlPlane`, with `LoginMethod`, `BrowserLoginOptions` and `InteractiveLoginOptions`; the private `nativeSignInConfig()`, `signInThroughBrowser()` and `exchangeBrowserCode()`; `presentBrowserLogin()` and `browserTimeout()`. `loginWithBrowser()` now runs on a private `deviceLogin()` that `interactiveLogin()` shares, so its `signal` can cancel the device login; `pollDeviceToken()` takes an internal `signal`. The device login's public options, defaults, prints and errors are unchanged.
- `src/native-auth.ts`: `SDK_CLIENT_ID`, `LOOPBACK_CALLBACK_PATH`, `DEFAULT_BROWSER_LOGIN_TIMEOUT_MS`, `MAX_DEVICE_NAME_LENGTH`, `newState()`, `loopbackRedirectUri()`, `browserAuthorizationUrl()`, `defaultDeviceName()`, `canOpenBrowser()` and `NativeSignInConfig`. `beginNativeSignIn()` draws its state from `newState()` (the same 24 random bytes).
- `src/loopback.ts` (new, Node only): `LoopbackListener` on `node:net` and the pure `classifyRequest()` and `responseBytes()`. `src/loopback.browser.ts` (new) is its browser twin, mapped in `package.json`'s `browser` field.
- Tests: `test/browser-login-vectors.json` (vendored byte for byte, sha256 `9058adf2ad30fd8b7f255882ce718865170d0d4b84d36f8fbfa23bde51d1651e`), `test/browser-login-vectors.test.ts`, `test/browser-login.test.ts`; `test/browser-smoke.test.ts` gains the loopback stub checks and a sandboxed sign-in.
- Parity: `contracts/sdk-parity.json` adds the candidate digest `49744ee385bf` beside the current `57c7e71f6456`, records `browser-login` (required) with its implementation and test hashes, and refreshes the `src/control.ts` hash in `api-errors`, `chat-apps`, `connection-admission`, `connection-kinds`, `control` and `device-login`, and the `src/native-auth.ts` hash in `control`, after the suite passed on the changed files. `contracts/conformance-results.json` gains the 98 browser-login results; every other vector's record is byte-identical to `main`'s.
- Version 0.11.0 (`package.json`, `package-lock.json`, `src/version.ts`); CHANGELOG, README ("Sign in"; the quick start uses `interactiveLogin()`), AGENTS.md, QUICK_FACTS.md, FAQ.md, AUDIT.md (B1-B7) and SUGGESTIONS.md (#7-#10).

### Porting-brief decisions, as implemented

| Decision | Here |
| :--- | :--- |
| Configuration from `GET /v1/auth/native/config`; 404 means no browser sign-in; unusable 2xx is an error with no status; `loopback_redirect_uri` ignored | `nativeSignInConfig()`, `NativeSignInConfig.fromResponse()` |
| Refuse a cleartext API before anything is asked or opened | `assertSecureTokenExchange()` first in `browserLogin()`, `interactiveLogin({ method: "browser" })`, and as "not usable" in `auto` (AUDIT.md B2 on the error type) |
| Verifier 64 random bytes (86 characters), state 24 (32), S256 challenge | `newVerifier()`, `newState()`, `challengeFor()` |
| Bind `127.0.0.1:0` before the URL; never `0.0.0.0`, `::1` or a name | `LoopbackListener.start()`; the redirect from `loopbackRedirectUri(port)` |
| Only `GET /callback`; 404 otherwise; 400 for an unreadable or 16 KiB+ head; missing, repeated or wrong state is 400 and the wait goes on, compared in constant time as UTF-8 | `classifyRequest()` (`timingSafeEqual` after a length check), the head reader in `LoopbackListener` |
| Error wins over code; exactly one non-empty code; values decoded once as a form | `classifyRequest()`, `queryPairs()`/`unquote()` (Python's `parse_qsl` rules) |
| Stop listening on acceptance; a second answer on an open connection is 400; the accepted tab is answered after the sign-in ends (60 s bound); close waits at most 1 s for it and closes the rest without waiting | `serve()`, `answerAccepted()`, `close()` |
| Five page headers on every answer, `Connection: close`, a page that loads nothing, no request line ever logged | `PAGE_HEADERS`, `responseBytes()`; a `node:net` server with no logging |
| URL parameters in the contract's order, RFC 3986 encoding (`! ' ( ) *` too), scope left out when empty, `device_name` cut to 120 code points | `browserAuthorizationUrl()` |
| Always show the URL (`Opening your browser...` / `To sign in to Thalovant, visit:`), `prompt` takes the print's place, open without blocking | `presentBrowserLogin()`; the opener is called unawaited and its failure ignored; default `openExternalUrl()` (`open`, `xdg-open`, `rundll32 url.dll,FileProtocolHandler`, never `cmd /c start`) |
| Exchange exactly four fields at `token_endpoint`, never retried; 2xx without an object `access_token` has no status; keep the token as a device login does | `exchangeBrowserCode()`, `acceptToken()` |
| Timeout on a monotonic clock, never early; expired and denied reuse the device-login errors with no status | `LoopbackListener.wait()` (`performance.now()`, re-armed), `ThalovantDeviceLoginExpiredError`, `ThalovantDeviceLoginDeniedError` |
| No code, verifier, state or token in an error | `apiError(..., [code, verifier, state])` scrubs the body before parsing, so neither the message nor `problem` (keys included) carries them; no `cause` is attached |
| Chooser: `device` never asks for the configuration; `browser` raises its failures; `auto` needs `canOpenBrowser()` and a usable configuration; no fallback once opened; `timeoutMs` defaults per method | `interactiveLogin()` |
| Cancellation and an injectable opener | `signal` (`AbortSignal`) in both calls, closing the port; `openUrl`, the name `loginWithBrowser()` already uses (AUDIT.md B7) |

### Verification

| Command | Result |
| :--- | :--- |
| `npm ci` | 0 vulnerabilities |
| `npm test` (`tsc`, then `node --test dist/test/*.test.js`) | 907 tests: 906 passed, 1 skipped (live interop, needs `THALOVANT_INTEROP_WSS`), 0 failed |
| `node --test dist/test/browser-login-vectors.test.js` | 125 passed: all 98 vector cases plus the 24 callbacks through a real listener and 3 checks of the file itself |
| `node --test dist/test/browser-login.test.js` | 33 passed |
| `npm run record-conformance` | 907 tests, 906 passed, 1 skipped; `browser-login-vectors.json` recorded (file digest `b17cb43466c0`), all 98 case digests equal to the Python reference's `contracts/conformance-results.json`; every other vector unchanged |
| `python check-sdk-parity.py --reference <python main 44b6e2b> --workspace <ws> --consumer thalovant-node-sdk` | verified; one rollout note (`browser-login` ahead of the current reference) |
| `python check-sdk-parity.py --workspace <ws> --consumer thalovant-node-sdk` from PR #113's head (e3999cb) | verified, nothing outstanding |
| `npx tsc -p tsconfig.json --noEmit --noUnusedLocals --noUnusedParameters` (no lint step exists) | nothing in the changed files; 7 findings already on `main`, in `src/client.ts`, `src/noise.ts`, `test/sdk.test.ts`, `test/link-keeping-vectors.test.ts` |
| `node --test --experimental-test-coverage` over the browser sign-in tests | `dist/src/loopback.js` 96.7 % lines, `dist/src/native-auth.js` 98.9 % lines with `native-auth.test.js` (the rest: defensive branches) |
| `npm audit --audit-level=high`, `npm pack --dry-run` | 0 vulnerabilities; 0.11.0, 122 files, `loopback.js` and `loopback.browser.js` included |
| Clean consumer: install the packed tarball, `tsc --noEmit` with `skipLibCheck: false` over the new API, ESM import smoke | passed |

Not run: a live sign-in (thalovant-api #501 is not deployed, AUDIT.md B5) and Windows or macOS (the listener and the opener are platform code; CI runs Linux only).

### Transparency Report

- **AI Model:** Claude Opus 5.5 (`claude-opus-5-5`), as a Claude Code agent directed by the release lead.
- **Actions Taken:** Read the Python reference (porting brief, `native_auth.py`, `_loopback.py`, `control.py`, both test files, the vectors, the parity entry and checker); wrote `src/loopback.ts`, `src/loopback.browser.ts`, the browser sign-in parts of `src/native-auth.ts` and `src/control.ts`, the three test files and the browser bundle checks; vendored the vectors; regenerated `contracts/conformance-results.json` with `npm run record-conformance`; updated `contracts/sdk-parity.json` only for files this change touched, after the suite passed; wrote the documentation and these records.
- **Oversight:** No human review yet. The change is a pull request against `main`, unmerged; the lead merges, after the Python producer's gate. Nothing was tagged, released or published.

## 2026-11-08 — CodeRabbit review-body items re-checked (#31-#89)

All 22 review-body items on twelve merged PRs were checked again against `main` (9dc7a1d, after 0.10.0). This covers the eighteen items on #31-#81 from the 2026-11-03 sweep, plus #87 (one item) and #89 (three items), which were answered on their PRs in September but were not in this report. None is still a defect, so nothing under `src/` changes.

| PR | Item | Outcome on 9dc7a1d |
| :--- | :--- | :--- |
| #31 | `detailString` stops at the first non-null field | Fixed in 07a7c93 (#56); unchanged |
| #31 | Cover token-shaped key names | Fixed in the #31 squash (6bfed4d); `src/redact.ts` `SECRET_KEY_NAMES` unchanged. Names are matched exactly, so a key the list lacks (`id_token`, `session_token`) is not redacted. No record the SDK reads carries one today (AUDIT.md, Notes) |
| #31 | `@internal` + `stripInternal` could leave dangling types | Not a defect, checked again on 0.10.0. Its chat apps module adds twelve `@internal` declarations. The packed 0.10.0 tarball type-checks in a clean consumer with `skipLibCheck: false`, imports as ESM, and its typings name none of the internal declarations |
| #31 | `deepEqual` in the `includeSecrets` checks | Fixed in 9eb0e58 (#106) |
| #36 | Synthetic test password | Declined, as before: an in-process mock transport, not a credential |
| #39, #64, #68, #81 | Run the release validation | Not applicable: `ci.yml` runs `npm ci`, `npm test` and `npm pack --dry-run` on every PR, and `publish.yml` smoke-tests the published package |
| #39 | `requestReply` in the public API | Fixed in the #39 squash (acab13d); still absent from the 0.10.0 ESM namespace and typings |
| #41 | README documents deleted crypto helpers | No longer applies: the README has been a landing page since #92 (f85fa0e) |
| #41 | `client.connect()` caps the handshake at 6000 ms | Not a defect: 6,000 ms is the documented client default and the PSK is WASM-derived and cached (#44); the 0.3.0 CHANGELOG line was corrected in 9eb0e58 (#106) |
| #41 | Async PSK derivation (2 items) | Fixed in 8223603 (#44): `pskFor` awaits `derivePskAsync` |
| #41 | A non-object pin file drops every pin | Fixed in 07a7c93 (#56): `readPins` throws `ThalovantIdentityError` |
| #46 | `/disconnect` outlives the connect deadline | Fixed in 0358a0b (#47): `disconnectHttp(deadline)` |
| #56 | Smoke-test the published package | Fixed in the #56 squash (07a7c93) |
| #59 | Document `listHubSkillHistory` | No longer applies to the README; the docs site's Node page lists it |
| #87 | README: "about ninety seconds" vs the 180000 ms default | Not valid when raised: ninety seconds is how long admission usually takes, and the timeout is deliberately twice that. The README is now a landing page, so the line is gone |
| #89 | A failed legacy-state adoption was swallowed | Fixed before merge (b4e7c8d, in the 59d57bb squash): `startNoiseHandshake` lets the adoption error propagate (`test/noise-key-folder.test.ts`) |
| #89 | `handshakeDoneHere` set after message 3 was sent | Fixed before merge (b4e7c8d): set as soon as XX message 3 exists (`test/link-carrier-vectors.test.ts`) |
| #89 | `\u`-escaped JSON syntax characters in secret scrubbing | Declined, with an updated reason. Since 0.10.0 the scrubbed values include user-entered bridge secrets, which may hold `"` or `\`. Those are covered: the API writes them `\"` and `\\`, the spelling `JSON.stringify` gives, and a check with Python's `json.dumps` bodies (both `ensure_ascii` modes) shows them scrubbed. Only spellings the API does not write get past it: a `\u`-escaped ASCII character (`\u0022`), `\/`, or non-ASCII escaped in some places and not others. Recorded as a limitation in AUDIT.md, with the complete fix in SUGGESTIONS.md #6 |

### Verification

- `npm ci && npm test`: 748 tests, 747 passed, 1 skipped, 0 failed, on 9dc7a1d.
- `npm pack`, then a clean consumer project with `skipLibCheck: false`: `tsc` passes; `import("@thalovant/sdk")` loads 202 exports, without `requestReply` or `bridgeCreateBody`.
- The reference's `scripts/check-sdk-parity.py --consumer thalovant-node-sdk` passes.
- This change touches only `AUDIT.md`, `SUGGESTIONS.md` and this report. None of them is a release path, so `auto-release.yml` cuts no release.

### Transparency Report

- **AI Model:** Claude Opus 5.5 (`claude-opus-5-5`).
- **Actions Taken:** Read every review body in full and checked each item against current code. Re-ran the packed-typings check on 0.10.0 and the scrubbing check on JSON bodies. Wrote this entry, the AUDIT.md limitation and SUGGESTIONS.md #6. Posted a corrected reason on #89.
- **Oversight:** Run by an agent on the repository owner's request to close out every CodeRabbit finding. Merged through the normal CI gates. No release was cut.

## 2026-11-03: chat apps (0.10.0)

**Change.** Added the owner routes under `/v1/bridges` to `ThalovantControlPlane` (`src/control.ts`), their models, readers, request bodies and `SecretValue` (`src/chat-apps.ts`), the exports (`src/index.ts`), and `ThalovantApiError.fields` (`src/errors.ts`). Version 0.10.0 in `package.json`, `package-lock.json` and `src/version.ts`. README "Chat apps" section, CHANGELOG entry, and a `chat-apps` entry in `contracts/sdk-parity.json` with refreshed hashes for the capabilities whose evidence files changed.

**Rationale.** Hub owners can connect chat networks to their hubs; the SDKs and the MCP server expose the same owner routes with parallel names. The Python SDK is the parity reference.

**Verification.**
- `npm ci`, `npm audit --audit-level=high` (0 vulnerabilities), `npm test` (748 tests: 747 passed, 1 skipped live-interop test that needs credentials), `npm pack --dry-run` (116 files), on Node.js 22 locally; CI runs Node.js 20, 22 and 24.
- `test/chat-apps.test.ts`: 31 tests covering every route, parsing with unknown enumeration values and absent optional members, errors with `code` and `fields`, the plan and auth error classes, and secrets absent from every printed form.
- The shared api-error vectors still pass; one local assertion now expects `fields: []` in the error's JSON, and a new one checks that an explicit `fields` wins over the problem's.
- CodeRabbit review: a status without `source` now reads as `unavailable` instead of being refused; `listBridges()` documents that it returns one bounded answer; the explicit-`fields` tests (a list and an empty list) and an empty-`source` test were added. Declined, with reasons in the review threads: making `fields` non-enumerable, and scrubbing echoed secrets shorter than 8 characters.
- Parity checker run as a consumer: verified, with the expected rollout note that the reference does not know `chat-apps` yet.

### Transparency report

- **AI model:** Claude Opus 5.5 (`claude-opus-5-5`).
- **Actions taken:** wrote the chat apps module, the control-plane methods, the error `fields` member, the tests, README, CHANGELOG, parity entry and these repository notes; ran the test suite, package check and parity checker.
- **Oversight:** automated tests and CI, CodeRabbit review on the pull request, merged by the repository owner's delegated agent.

## 2026-11-03 — CodeRabbit review-body items (#31, #36, #39, #41, #46, #56, #59, #64, #68, #81)

CodeRabbit also left items in its review bodies ("Nitpick comments", "Outside diff range comments"). These are not threads, so nothing tracked them. Eighteen items on ten merged PRs were checked against `main` (6dc4e48); each old PR has a comment listing its items and their outcome.

| PR | Item | Outcome |
| :--- | :--- | :--- |
| #31 | `detailString` stops at the first non-null field | Already fixed in 07a7c93 (#56): each of `msg`, `message`, `detail` is tried in turn |
| #31 | Cover token-shaped key names | Already fixed in the #31 squash (6bfed4d): `src/redact.ts` lists `token`, `accesstoken`, `refreshtoken`, `apisecret`, `secretkey`, `credentials`, `authorization` |
| #31 | `@internal` + `stripInternal` could leave dangling types | Verified, not a defect: the packed 0.9.11 tarball type-checks in a clean consumer with `skipLibCheck: false`, and no published `.d.ts` names `DevicePollOptions` or `requestReply` |
| #31 | `deepEqual` in the `includeSecrets` checks | Fixed here: `assert.deepStrictEqual` (test only) |
| #36 | Synthetic test password `"secret"` | Declined: offline mock fixtures, not a credential; a rename churns a parity-pinned test file for no security gain |
| #39 | Release validation for 0.2.38 | Not applicable: `ci.yml` runs `npm ci`, `npm test`, `npm pack --dry-run` on every PR, and `publish.yml` smoke-tests the published package |
| #39 | `requestReply` in the public API | Already fixed in the #39 squash (acab13d): `src/index.ts` exports the intent models by name only |
| #41 | README documents deleted crypto helpers | No longer applies: the README is a landing page and neither it nor the docs site names them |
| #41 | `client.connect()` caps the handshake at 6000 ms | Code unchanged: 6,000 ms is the documented default and the PSK is WASM-derived and cached since 0.3.2 (#44). The 0.3.0 CHANGELOG line that promised 20 s is corrected here |
| #41 | Async PSK derivation (2 items) | Already fixed in 8223603 (#44): `pskFor` awaits `derivePskAsync` |
| #41 | A non-object pin file drops every pin | Already fixed in 07a7c93 (#56): `readPins` throws `ThalovantIdentityError` |
| #46 | `/disconnect` outlives the connect deadline | Already fixed in 0358a0b (#47): failed-connect cleanup runs within the connect deadline; `test/transport-deadlines.test.ts` |
| #56 | Smoke-test the published package | Already fixed in the #56 squash (07a7c93): `publish.yml` "Smoke-test the public npm package" |
| #59 | Document `listHubSkillHistory` | No longer applies to the README; the docs site Node page lists it |
| #64, #68, #81 | Run the release validation | Not applicable, as for #39 |

### Verification

- `npm ci && npm test` pass; the reference's `scripts/check-sdk-parity.py --consumer thalovant-node-sdk` passes with the refreshed `test/sdk.test.ts` hash.
- The change touches only `test/`, `contracts/`, `CHANGELOG.md` and these reports, none of which are release paths, so `auto-release.yml` cuts no release.

## 2026-11-03 — CodeRabbit follow-ups (#80, #84, #86)

Four review threads were still open on merged pull requests. Each was checked against `main` (a09a32a) before acting.

| Thread | Finding | Outcome |
| :--- | :--- | :--- |
| #84 `src/language-matching.ts` | Document the byte comparison in `usualForm()` and put its source and test under the listing parity capability | Fixed: `contracts/sdk-parity.json` `listing` declares `src/language-matching.ts`, `src/language-matching-data.ts` and `test/usual-form.test.ts`; CHANGELOG entry |
| #80 `package.json` | Make `record-conformance` portable | Already fixed in the #80 squash (1423a0c): `scripts/record-conformance.mjs` sets the variable through `env` and cleans up in `finally` |
| #86 `src/control.ts` (device-token poll) | Redact the device code on the non-pending error branch | Already fixed in #89 (59d57bb); covered by `test/home-link.test.ts` "a refused device-token poll never repeats the device code" |
| #86 `src/control.ts` (`apiError`) | Redact JSON-escaped secrets before parsing | Already fixed in #89 (59d57bb): `redactSecretsInText` + `jsonSpellings` in `src/redact.ts`; covered by `test/home-link.test.ts` "a secret the SDK sent is redacted in its JSON-escaped spellings too" |

### Verification

- `npm ci && npm test`: 717 tests, 716 passed, 1 skipped, 0 failed.
- The reference's `scripts/check-sdk-parity.py --consumer thalovant-node-sdk` passes with the new contract.
- Gate evidence: with the new contract, a one-line edit to `src/language-matching.ts` fails the check (`listing: implementation changed: src/language-matching.ts`); with the old contract the same edit passes. That is the gap the thread named.

## Transparency Report

- **AI Model**: Claude Opus 5.5.
- **Actions Taken**: Read the four threads, then the review-body items, against the current code and tests; switched three test assertions to strict comparison; corrected the 0.3.0 CHANGELOG line about the connect default; added three files to the `listing` capability with their SHA-256 evidence; wrote the CHANGELOG entry, this report and `AUDIT.md`; replied on the threads.
- **Oversight**: Run by an agent on the repository owner's request to handle every open CodeRabbit thread; merged through the normal CI gates. No package file changes, so `auto-release.yml` cuts no release.

**Managed hub recovery.** Exercise the default wait, explicit timeouts and unrelated progress with test/ask-wait-deadlines.test.ts and the dropped-link socket tests.
