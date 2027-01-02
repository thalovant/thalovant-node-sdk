# Audit

## 2027-01-01 - Fixed: the access key on `ws://`, the Noise key in `localStorage`; `getProfile()` was missing

Nothing in this entry was compiled or run: this change was written on a machine that may not build. The tests named below have never run.

Found, on `main` at `a149e7b`:

- **The access key on a cleartext link.** `authorizedUrl` (`src/transport-core.ts:1456-1464`) took `ws://` for any host and put the access key in the URL query (line 1462); `connectWss` dialled it (line 1254). HTTPS polling (`baseUrl`) and MQTT already refused a link without TLS.
- **The private key in `localStorage`.** `writeNoiseState` (`src/platform/browser.ts:265`) kept the Noise private key, and the keys derived from the password, where any script on the page's origin could read them for as long as the browser kept them.
- **No `getProfile()`.** The Python SDK has `get_profile` (`src/thalovant/control.py:1376` and `:3624`).

Fixed:

- `authorizedUrl` (`src/transport-core.ts:1516`) refuses `ws://` unless the host is loopback (`isLoopbackHost`, line 1501) or `allowCleartext` is `true`, before the key is added and before any socket. The error is `ThalovantCleartextRefusedError` (`src/errors.ts`) and names the host only. Tests: `test/cleartext-refusal.test.ts`.
- `HubSession.run()` stops on that refusal at once (`keepLink`, `src/session.ts`) and does not wait out a retry an earlier refused dial left; a question does not wait for the link (`worthWaitingFor`, `src/question.ts`). The first version of this change retried it for ever. The supervisor and the shared link-keeping vectors are as they were. Same tests.
- The secrets live in `sessionStorage`, in memory or in `localStorage`, as `setNoiseKeyPersistence` says (`src/platform/browser.ts:258`); `sessionStorage` is the default. An older entry is moved out of `localStorage` when it is first read. Tests: `test/browser-noise-storage.test.ts`.
- `ThalovantControlPlane.getProfile()` and `AccountProfile` (`src/control.ts`). Tests: `test/account-profile.test.ts`.

Why not a key no script can read: the handshake computes with the raw private key (`x25519.getSharedSecret`, `src/noise.ts:626`), and a non-extractable WebCrypto key never gives those bytes. It would need an asynchronous handshake on WebCrypto's X25519, which older browsers do not have. See `SUGGESTIONS.md`.

Still open:

- **A script in an open tab can read the key** from `sessionStorage`. What is gone is the copy that stayed after the tab. `"memory"` keeps it out of storage; no setting protects a page that runs hostile code.
- **Tabs do not share a key any more.** With the default, two tabs with one identity show the hub two keys, and it refuses the second. `"persistent"` restores the shared key.
- **The old entry goes only on a connect.** A page that loads the SDK and never connects, or that stops using a `noiseStateDir` of its own, leaves it in `localStorage`.
- **A session only warmed in the background does not report a refused address.** `warm()` and `probe()` swallow every error, this one included, and dial again on the retry ladder when the host calls them. No socket is opened. `run()` and `ask()` reject with it.
- **Loopback, compared with the Go SDK.** An IPv4-mapped `::ffff:127.0.0.1` is refused here and allowed there. `127.1` and `2130706433` are allowed here, because `URL` turns them into `127.0.0.1` before the check and that is what is dialled; there they are refused. Read, not run.
- **`localhost` is trusted by name.** A machine whose `localhost` points elsewhere sends the key there.

## 2026-12-26 - Fixed on Node: a hub that is gone without a word kept its link

A hub that lost its power, or a router that forgot the connection, was found out when a question went unanswered. On Node the WebSocket link now pings after 20 seconds of silence and ends when nothing comes back within 10 (`keepAsking`, [`src/platform/node.ts`](src/platform/node.ts); [`test/ping.test.ts`](test/ping.test.ts)). Known limits:

- **Browsers.** A page cannot send a ping, so nothing changes there (see `SUGGESTIONS.md`).
- **A long upload on a slow line.** The hub's answer cannot come before the hub has read what was written ahead of the ping. If that takes more than 10 seconds and the hub says nothing meanwhile, a sound link is dropped. The Python SDK has the same limit. Read, not measured.
- Only the WebSocket link pings. MQTT has its own keep-alive, and HTTPS polling asks the hub all the time.
- Tried on loopback hubs with shortened times, not on a hub that lost its power.

## 2026-12-26 - A session follows a sleep and a new network; what it does not notice

`HubSession.run()` replaces its link when the computer moved ([`src/moves.ts`](src/moves.ts), `keepLink` and `leaveBehind` in [`src/session.ts`](src/session.ts), [`test/moves.test.ts`](test/moves.test.ts)). Known limits:

- A session nobody runs is not watched, and a sleep of less than 20 seconds on the same network is not seen. On Node, a link that such a sleep broke is found out by the ping since 0.13.17 (see above).
- A temporary IPv6 address that is renewed, or a VPN that starts, replaces a link that may still have worked. So does a clock put forward by more than 20 seconds. It costs one reconnection, never a question.
- In a browser only the `online` event tells of a new network. A change from one network to the other without a moment offline is not seen. A hidden page needs a sleep of more than 80 seconds, because its timers may run once a minute (`timersHeldBack`, [`src/platform/browser.ts`](src/platform/browser.ts)).
- HTTPS polling and MQTT say goodbye to the hub when they close. On a dead network that takes seconds. It holds up no dial, but `HubSession.close()` waits for it. A real change of network was not tried with either of them.
- An old client whose close failed is kept until `HubSession.close()`, which tries again.
- **MQTT status.** The broker publishes the old connection's will, a retained "offline", when it finds that connection dead: up to 90 seconds later (`keepalive: 60`, [`src/transport-mqtt.ts`](src/transport-mqtt.ts)). That can replace the new link's "online" while the new link is up. Read, not tried on a broker. A client id that stays the same would let the broker end the old connection first.
- **HTTPS polling.** The hub knows the old and the new link by the same access key. When the old `/disconnect` takes more than 250 ms, the new link is asked for before the old one is given back: the hub can refuse it until then, and a late `/disconnect` could end the new one. Read, not tried on a hub.
- `HubSession.reply()` sent while the session is still dialling for a question waits for that question (seen by reading, not changed).

Fixed on the way: a drop whose close failed ended `run()` with that error, and a client that would not close would have been retried without a pause. Both follow the retry ladder now (test "a dropped link that fails to close leaves run() on the ladder"). A WebSocket closed on a dead network kept the process alive for up to 30 seconds; it is cut after 2 (`NodePlatformWebSocket.close`, [`src/platform/node.ts`](src/platform/node.ts)).

Fixed after the automated review, each with a test that fails without it:

- A dial that an old link's failed close stopped did not count for the next step: the first step came twice (`keepLink`).
- An MQTT client that lost its connection while closing connected again and sent its "offline" then (`HiveMindMqttTransport.disconnect`).
- `HubSession.reply()` that failed during a question rejected only when that question was done, and then dropped the link.
- A reply still waiting for the hub's word resolved when a move closed its link. The session's own close counted as the caller's (`markGivenUp`, [`src/question.ts`](src/question.ts)). It is counted at the close itself (`hangUps`, [`src/client.ts`](src/client.ts)), so the same client connecting again does not change what an older reply is told.

## 2026-12-25 - Fixed in 0.13.15: a question's time was counted in pieces, and a question already given up on could be sent

Evidence: [`test/question-deadline.test.ts`](test/question-deadline.test.ts) on 0.13.14 (commit 9293a7a): none of its 13 tests pass.

- `HubSession.ask()` ([`src/session.ts`](src/session.ts)) bounded neither the wait in the session's queue nor the first dial, could not be aborted there, and closed the client for every error that was no answer. Now `within()` bounds each step, and an error the client marks as unsent keeps a live client.
- `ThalovantClient.ask()` ([`src/client.ts`](src/client.ts)) gave the transport nothing to withdraw a queued question with, and opened a second recovery window after the session's. `QuestionSend` ([`src/question.ts`](src/question.ts)) is asked just before the first byte (`sendHiveMessage`, [`src/transport-core.ts`](src/transport-core.ts)), and the session hands its `QuestionWait` over.
- A `signal` that aborted as the message before the question ended rejected `ask()` before the question was withdrawn, and it was written. `onAbort` withdraws it first; the test aborts at each of 30 microtasks.
- `linkProven` was one flag. `linkProof` numbers the connections, so an older wait cannot erase a newer one.
- The entry of 2026-12-17 in `MAINTENANCE_REPORT.md` recorded Python reference `3518b4993cd9` without its session change. It is ported now: a dial that hangs holds neither a later question past its window nor `close()`, an unattended one (`warm()`, `run()`) included.
- `redactUrlUserinfo()` ([`src/redact.ts`](src/redact.ts)) cut a line break directly after the `@` along with the credentials, cut the path of `mqtt:/alice@example.com` as if it were a login, rewrote `https:user:pw@host` instead of only cutting it, and showed a password that holds a backslash. A blank `defaultPort` hid a filled `port` ([`src/identity.ts`](src/identity.ts)). Both now follow thalovant-python-sdk #135 (`docs/question-deadlines-porting.md`), and a selected endpoint prints without `user:password@`. Tests: [`test/parity-0-14-2.test.ts`](test/parity-0-14-2.test.ts).

Still open:

- **A `transport` of your own** cannot say that a question is still queued inside it, so once it has the question the SDK assumes the hub may have it.
- **A client that comes up after `HubSession.close()` and fails to close** is not reported by that `close()`. The session keeps it, and another `close()` tries again and reports the failure.
- **A `connect` function that resolves with a client which is not connected yet.** The client makes the link itself, and when that fails the question ends at once. A Python session asks again inside the 6 seconds.
- **A printed create result still shows the client record**, without its secrets. The Python SDK leaves the client out of its printed form.

## 2026-12-24 - Fixed in 0.13.14: a send reported success on a link the hub refused; open: questions and `connect()` on such a link

Found by reading `main` at 5dd9d00 against thalovant-python-sdk #134, then shown by tests. `ThalovantClient.emit()` resolved as soon as `emitBus()` had written its frame, and `HiveMindWSSTransport` counts a link as up once this client has written the last XX handshake message (`handshakeDoneHere`, `completeHandshake()` in [`src/transport-core.ts`](src/transport-core.ts)). A hub that pinned another key for the client answers that message by closing. A send made in between resolved, and the close was read by nobody.

Evidence, [`test/sent-means-accepted.test.ts`](test/sent-means-accepted.test.ts) run against unfixed `main` (the fake hub reads the HELLO and the message, then closes): 27 cases got `returned` where the client-key-rejected error is expected (every public send, with close 1008 and with no status), and 2 got `HiveMind WSS transport is not connected.` (the close won the race against the write). `healthcheck()` right after `connect()` on such a link said `connected: true, handshakeComplete: true` and had no way to say more.

Fixed:

- Each session has its own verdict (`SessionVerdict`, [`src/transport-core.ts`](src/transport-core.ts)): accepted after KK, on a frame from the hub (`handleRawMessage`), or when the link is still open 750 ms after the handshake (`HiveMindWSSTransport.beginSettling`, `windowClosing`); ended by the close, as a refusal when the code is 1000, 1005 or 1008. HTTPS polling and MQTT accept at once (`HiveMindHttpTransport.beginSettling`): over HTTPS the hub answers every request, and a broker relays no close.
- A send takes hold of its session's verdict before the write and waits on it after (`ThalovantClient.publish`, [`src/client.ts`](src/client.ts)). The frame is written once.
- `ThalovantClient.checkHealth()` waits the same way; `TransportHealth.confirmed` says what `healthcheck()` knows without waiting.
- "Still open when the window ends" is decided after the socket was read (`windowClosing` runs for eight turns of the event loop, each after I/O): a program that holds the loop past the window with the hub's close unread on the socket still gets the refusal (tests "the program holds the event loop past the window ...").
- The close handler settles the verdict of its own socket even when the transport has moved on to another, and a socket this side retires while it is still open ends unconfirmed, not refused (`retire`).

Open, by design or left for later:

- `ask()` and `query()` on a refused link still wait out their deadline and reject with `ThalovantTimeoutError`. Measured on this branch with a local fake hub that reads the question and closes with 1008, `ask("bonjour", { timeoutMs: 3000 })`: `ThalovantTimeoutError: Hub did not finish handling the utterance within 3000ms.` after 3002 ms, with `connectionInfo().refused` true. See `SUGGESTIONS.md`.
- `connect()` and `connectWithInfo()` still resolve before the hub's verdict, and `HubSession.connected` can be true inside the window for a link `run()` did not open.
- A hub that drops a connection for misbehaviour (a `broadcast` without admin standing, say) with code 1000, 1005 or 1008, inside 750 ms of an XX handshake and before it sent anything, is read as a refusal of this client's key. That is the shared link-keeping rule (`closeRefuses`, [`src/link-keeping.ts`](src/link-keeping.ts)); the code alone cannot tell the two apart.
- Over MQTT and with a custom transport no refusal can be seen; `confirmed` over MQTT only says the handshake completed.
- In a browser the turn after the socket was read is a zero timer, not `setImmediate` (`afterSocketRead`). The held-loop case is tested on Node only; `test/browser-smoke.test.ts` uses a stub socket.

## 2026-12-17 - Fixed: a question was lost to a short disconnect; open: one written to a dying link

A question asked while the link was down, or whose link died before its first byte, failed at once (`ThalovantClient.ask()` (`src/client.ts`, `src/question.ts`); `test/question-over-a-dropped-link.test.ts`). Fixed by a bounded wait. Still open by design: a question written to a connection that is already dead but not yet known to be, or cut mid-answer, fails and is not resent, because nothing says whether the hub ran it.

## 2026-12-14 - Fixed in 0.13.10: redaction rewrote the URL and over-cut at a backslash

`redactUrlUserinfo()` (`src/redact.ts`) let the authority run through a backslash, so `https://user:pw@host\path@x` lost its host, and its tab/newline retry went through `new URL`, which removed a newline from the path. Now scheme-aware and cut from the original text (`test/parity-0-14-2.test.ts`).

## 2026-12-14 - Fixed in 0.13.8 (Python 0.14.2): three gaps, one of them a leak

- **`asObject()` returned a password for a URL that does not parse** (`redactUrlUserinfo()`, `src/redact.ts`): it used `new URL()` and, on a throw, returned the value as it was. `https://user:pw@host:99999`, `https://user:pw@:8443` and `https://user:pw@[::1/x` kept `user:pw@` in `ThalovantIdentity.asObject()`, `BootstrapIdentityResult.asObject().selectedEndpoint` and the data-plane endpoints, and a scheme-less `//user:pw@host` was never cut in the raw `hub` and `client` records. Now only `user:password@` is cut from the authority, as written (`test/parity-0-14-2.test.ts`, "asObject() without secrets keeps the host as written ..."). The query string is not redacted, as in Python.
- **`ThalovantApiError.detail` did not read `message`** (the intercom refusals carry their sentence there), and an empty `fields` list at the top fell through to the one inside `detail` (`src/errors.ts`, `problemFields()`, `problemFieldNames()`). Shared vectors now run both (`test/api-error-vectors.json`, eight new cases).
- **`ThalovantApiError.problem` kept `input` and `ctx` on intercom errors** (was review L5): removed at any depth on every `/v1/hubs/{id}/intercom` route (`withoutMembers()`, `src/redact.ts`; `apiError()`, `src/control.ts`). It removes members, not text: a sentence the API writes into `detail` or `message` is kept as sent, so keeping a person's words out of those relies on the API (`thalovant-api` `app/middleware/errors.py` `NO_ECHO_FRAGMENT`).
- Verified already correct and now tested: an unreachable API keeps no `cause`; a native sign-in callback must reach the redirect URI's port.

## 2026-11-15 - Fixed in 0.13.2: `JSON.stringify(result)` / `console.log(result)` of a create result printed the credentials

`createClientIdentity()` (`src/control.ts`) returned a plain object holding `identity`, `hub` and `client`; `asObject()` redacted, nothing else did. Now redacted by `withRedactedDisplay()`; tests in `test/connector-connections.test.ts` (`a create result never prints its credentials ...`). Open by design: `JSON.stringify(ThalovantIdentity)`, `ApiToken` and `DeviceAuthorization` keep their secrets because that is the documented way to store them (`test/sdk.test.ts` pins it for the identity); `login()` and `loginWithBrowser()` return the API's raw token record, which `console.log` prints as sent. Proposed in `SUGGESTIONS.md`.

## Intercom (0.12.0): `AnnounceOptions` is a plain object, so `console.log(options)` prints the text (security review L4)

`AnnounceOptions` (`src/intercom.ts`) is an interface the caller builds; a `console.log(options)` or a logger that serialises it prints `text`. The Rust SDK redacts its `Debug` (the contract names Rust and Go only); in Node the SDK cannot change how the caller's own object prints. Documented in the porting brief; no SDK code logs it (`test/intercom.test.ts`). Not changed.

## Intercom (0.12.0): the timezone and Unicode checks use this runtime's databases

`timezoneName()` (`src/intercom.ts`) asks `Intl.DateTimeFormat`, which accepts any case, an alias and, on Node 22, an offset such as `+01:00`; the API asks Python's `zoneinfo`, which does not. The SDK refuses the offset form by shape and a name that is the right zone in the wrong case (`europe/paris`, `utc`), but an alias in the wrong case (`us/pacific`) passes here and is a 422 there. A runtime without `Intl` checks the shape only. `announcementText()` uses the engine's Unicode tables (`\p{Cc}`...) and `String.prototype.normalize`: a character assigned in a newer Unicode than the SDK's or the API's can pass in one and be refused in the other. The API's answer stays authoritative (`test/intercom.test.ts`, "an unusable do-not-disturb is refused before anything is sent").

## Intercom (0.12.0): fixed in the final-API round

- **Rooms, groups and the key length** (was L6): every target list is capped at 50 names of 64 characters and `idempotencyKey()` caps the key at 128 printable ASCII characters (`test/intercom.test.ts`, "a speakers target list holds at most 50 names of at most 64 characters", "an idempotency key is at most 128 printable ASCII characters").
- **A replayed announcement is marked** (`Announcement.replayed`, from `Idempotency-Replayed: true`; "a replayed announcement says so and a first answer does not").
- **The text rule is the API's** (was: 1-280 and control characters only; "a text the API would refuse is refused first and never echoed"). The trim is the API's too: `pyStrip()` takes what Python's `str.isspace` calls white space, so `\u001f hi` is accepted as the API accepts it and a BOM at the edge is refused as the API refuses it.
- **Quiet hours** that are on need a real IANA zone and `start !== end`; unknown `dnd`, `quiet_hours` and speaker keys are refused ("the speaker update takes only the documented fields").

## Intercom (0.12.0): fixed in review round 2 (CodeRabbit PR 112)

- **A fetch that ignores the abort signal held the `announce({ wait: true })` deadline** (`src/control.ts`, `announce` and `raceAbort`): each status read is now raced against the bounded signal (`test/intercom.test.ts`, "the wait deadline holds when an injected fetch ignores the abort signal", "... when an answer body never ends", "a caller's abort still rejects with an AbortError ...").
- **`urgent_scope_required` with the generic "Insufficient scopes" sentence was a plain `ThalovantAuthError`** (`apiError`): the intercom code now wins ("urgent_scope_required wins over the generic Insufficient scopes refusal ...").
- **Docs said `wait` needs `intercom:read` as well, and that cancel is owner/admin only**: both were wrong against the API (`thalovant-api` `app/auth/utils.py:232`, `app/routes/intercom.py` `cancel_announcement`); corrected.
- **Declined:** redacting the sent text from API error messages. The API strips `input` and `ctx` from every 422 under `/intercom/` (`thalovant-api` `app/middleware/errors.py` `NO_ECHO_FRAGMENT`), and a redaction of a short text would rewrite the `code` the typed errors are read from.

## Intercom (0.12.0): a poll that fails after the POST leaves an accepted announcement

`ThalovantControlPlane.announce({ wait: true })` (`src/control.ts`) sends the POST, then polls `getAnnouncement` (`intercom:read`, which `intercom:send` implies: `thalovant-api` `app/auth/utils.py` `expand_granted_scopes`). A 429 or a network error fails a poll after the announcement was accepted, and the rejection carries no announcement id (`test/intercom.test.ts`, "a failed poll rejects after the POST was accepted"). The answer is a fresh `idempotencyKey`: calling again with the same key replays the stored announcement (with its id) and does not send again. Not fixed in the SDK because a rejection cannot also return the announcement; the README and the JSDoc say so.

## Intercom (0.12.0): the settings reader is lenient

`intercomSettingsFromRecord()` (`src/intercom.ts`) reads a missing `plan_allowed` or `enabled` as `false`, as the Python reference does (`IntercomSettings.from_dict`), so a successful answer that omits one looks like a denial. Kept for parity (an unverified review finding): the API always sends both (`app/schemas/intercom.py`, `IntercomSettingsResource`), and changing one SDK alone would break the shared behaviour.

## Intercom (0.12.0): the text is in the request body

`announceBody()` (`src/intercom.ts`) builds the body that holds the text and `ThalovantControlPlane.announce()` (`src/control.ts`) sends it; nothing logs or throws it, and `Announcement` never carries it (`test/intercom.test.ts`, "announce sends the contract body"). It is not redacted from an error the API echoes it in (`ThalovantApiError.problem` keeps the body); the contract says the API never echoes it. The announcement list shape (`items`, `next_cursor`) is taken from the contract; `data` and `cursor` are accepted too. Not exercised against a live API.

## Browser sign-in (0.11.0, 2026-11-08)

Test run after the second review (Python #113 at 39e31d8): `npm test`, 970 tests, 969 passed, 1 skipped (the live interop test, AUDIT #5 below), 0 failed. Earlier rounds: 920 (919 passed) after the review, 907 (906) at first. `test/browser-login-vectors.test.ts` runs all 119 shared cases (and the 27 callbacks again through a real listener); every case's recorded digest equals the Python reference's at 39e31d8, and the 98 earlier cases record what they did before (`contracts/conformance-results.json`). `test/browser-login.test.ts` adds 33, `test/browser-smoke.test.ts` one. Parity: `check-sdk-parity.py --consumer thalovant-node-sdk` verifies against the current reference (Python `main`, 57c7e71f6456; one rollout note, the capability being ahead of it) and the final candidate (PR #113 head 39e31d8, 6dfb3bb31ac7; nothing outstanding).

| # | Finding | Evidence | Status |
| :--- | :--- | :--- | :--- |
| B1 | On Windows another process could bind the listener's port with `SO_REUSEADDR`: Node exposes no `SO_EXCLUSIVEADDRUSE`, and `exclusive: true` only keeps cluster workers from sharing the handle. The state still has to match, so a squatter receives at most a stray tab, never a code it can use without the verifier. | [`src/loopback.ts`](src/loopback.ts) line 276, `server.listen({ port: 0, host: "127.0.0.1", exclusive: true, backlog: 8 })`. | Accepted: a Node platform limit. Not testable on Linux CI. |
| B2 | A cleartext API URL is refused with a `TypeError` (the `assertSecureTokenExchange` that `completeNativeSignIn()` already throws), where the Python reference raises `ThalovantAPIError`. No vector covers it. | [`src/native-auth.ts`](src/native-auth.ts) line 237; [`src/control.ts`](src/control.ts) `browserLogin` (line 1105) and `interactiveLogin` (line 1137, which counts it as "not usable" in `auto`); [`test/browser-login.test.ts`](test/browser-login.test.ts) line 364. | Documented (README, CHANGELOG); see SUGGESTIONS.md #7. |
| B3 | An echoed authorization code under 8 characters was not replaced (the text pass's floor, #8 below). | `redactSecretsInString` in [`src/redact.ts`](src/redact.ts) now replaces a short secret where it stands alone, in a JSON body's decoded strings and in text; test "a short code is taken out of the error where it stands alone" in [`test/browser-login.test.ts`](test/browser-login.test.ts). | Fixed (CodeRabbit on #110). A short secret glued to a letter or digit (`cab1n` for `ab1`) is kept, so that it cannot take pieces out of words. |
| B4 | `src/platform/node.ts`'s header still says it is the only module besides `transport-mqtt.js` that may import `node:` builtins; `src/loopback.ts` now does too, behind the same `browser` map. Left as it is so that the `binary`, `identity` and `inventory` evidence does not move for a comment. | [`src/platform/node.ts`](src/platform/node.ts) line 2; [`src/loopback.ts`](src/loopback.ts) header; [`test/browser-smoke.test.ts`](test/browser-smoke.test.ts) asserts `node:net` and `dist/src/loopback.js` stay out of the browser bundle. | Open, cosmetic; fix with the next change to `platform/node.ts`. |
| B5 | Browser sign-in has not completed against the live API. thalovant-api #501 is live: on 2026-11-08 `GET https://api.thalovant.com/v1/auth/native/config`, read through the SDK's own configuration path, was usable (`https://dash.thalovant.com/authorize`, `/v1/auth/native/token`, `thalovant-sdk`). No person approved a sign-in, so the exchange is proved against loopback peers only. | The vectors' `sign_ins` and `chooser` sections. | Open: one manual sign-in before release. |
| B6 | The authorization endpoint parser refuses a backslash anywhere in `authorization_endpoint`, which the Python reference does not check. Stricter only; no vector has one. | [`src/native-auth.ts`](src/native-auth.ts) line 465. | Accepted: a backslash is not valid in a URL, and a browser reads it as `/`. |
| B7 | The injectable opener is named `openUrl`, as `loginWithBrowser()` already names it, rather than the porting brief's `opener`. | [`src/control.ts`](src/control.ts) lines 850, 894 and 915. | Accepted: one name for one hook across both sign-ins. |
| B8 | Port 0 in `authorization_endpoint` was unusable here and usable in the reference. | The final contract makes it unusable everywhere: `config/a dashboard address on port 0 is unusable`. | Closed: in the contract. |
| B9 | Four review items are being settled in the cross-SDK contract (thalovant-python-sdk#113, not yet published): an empty `deviceName` sent as none (CodeRabbit #6), only RFC 6749 `error` values kept from a callback (#8), the tab waiting for the end with no deadline of its own (#11), and a colon refused anywhere in `token_endpoint` (#13), plus a `HEAD` answer without a body. This SDK follows the published vectors (98 cases) until the final reference lands; its fixes for #8, #11 and #13 hold under both. | `test/browser-login-vectors.json` (vendored from e3999cb). | Closed: ported from 39e31d8 (digest 6dfb3bb31ac7), with the drain-before-close rule; see MAINTENANCE_REPORT.md. |
| B10 | Replacing a secret's spellings in a JSON body's text could cut a `\u` escape in two when the secret starts with the escape's own last digit (`\u0032` + `2…`): the body stopped parsing, `problem` was lost, and the message showed the raw text with the escaped spelling. It predates browser sign-in. | `apiError` in [`src/control.ts`](src/control.ts) now parses first and scrubs decoded values; test "an escape in front of a secret that starts with its own digit is not cut in two". | Fixed for every `apiError`, and for the device poll's own pending, denied and expired problems (`deviceTokenOnce`, `pollDeviceToken`), which use the same decoded scrub (`scrubbedJsonBody`). |
| B11 | A connection is drained for at most 2 seconds after its answer, then closed; the accepted tab's own connection is closed with the rest when the listener closes, after at most 1 second for its page. A browser that keeps sending past either bound can still see a reset. | [`src/loopback.ts`](src/loopback.ts) `drain()` and `close()`; tests "an early answer is not lost to a reset" (600 KB head, 600 KB unread body) and "draining a connection is bounded". | Accepted: the contract's bounds (2 s / 1 MiB). |
| B12 | Fixed here and not in the reference (Python 39e31d8), none of them covered by a vector: `_scrub` splits on `[redacted]` first, so a secret that begins with the marker keeps its tail; its regex alternation consumes a short code that overlaps the start of the verifier and leaves the verifier's rest; it leaves numbers alone, so a code of digits echoed as a number stays whole; the device-token poll's `problem` is not scrubbed; an oversized `HEAD` gets a 400 with a body. | [`src/redact.ts`](src/redact.ts) `redactSecretsInString`, `redactSecretsInJsonNumbers`; [`src/control.ts`](src/control.ts) `deviceTokenOnce`, `pollDeviceToken`; [`src/loopback.ts`](src/loopback.ts) `isHead`; the second-review tests in [`test/browser-login.test.ts`](test/browser-login.test.ts). | Reported to the release lead for the reference. |

## Chat apps (0.10.0, 2026-11-03)

Findings from the 2026-11-03 chat apps change. Test run: `npm test`, 748 tests, 747 passed, 1 skipped, 0 failed.

| # | Finding | Evidence | Status |
| :--- | :--- | :--- | :--- |
| 1 | `ThalovantApiError.fields` has no shared conformance vector: its behaviour (top-level `fields`, inside an object `detail`, strings only) is proved only by this repository's own tests. | `test/chat-apps.test.ts` ("a settings refusal carries its code...", "fields inside an object detail..."); `test/api-error-vectors.json` has no `fields` case. | Open; see SUGGESTIONS.md #1. |
| 2 | The `chat-apps` parity entry is ahead of the reference: the checker reports "declares capabilities the reference does not know yet: chat-apps" until the Python reference publishes it. | `contracts/sdk-parity.json` `capabilities.chat-apps`. | Expected rollout state. |
| 3 | `getBridgeAvatar()` reads the whole answer into memory without a size cap of its own; the API caps a picture at 1 MiB. | `src/control.ts`, `getBridgeAvatar`. | Accepted: the cap is the API's. |
| 4 | `requiredString()` in the control plane says "Hub resource is missing X" for every resource it reads, hub skill operations included. | `src/control.ts`, `function requiredString`. | Open, cosmetic. The chat apps readers use their own message (`src/chat-apps.ts`, `text()`). |
| 5 | The live interop test is skipped without credentials, so the Noise handshake against a live hub is not exercised in CI. | `test/noise-interop.test.ts` (skip message names `THALOVANT_INTEROP_WSS`). | Pre-existing. |
| 6 | CI has no lint step; type checking happens through `tsc` in `npm test`. | `.github/workflows/ci.yml`. | Pre-existing. |
| 7 | The CHANGELOG kept an "Unreleased" heading for changes that shipped in 0.9.9. | `CHANGELOG.md`; tag `v0.9.9`. | Fixed in this change (heading is now "0.9.9 — 2026-10-11"). |
| 8 | Secret scrubbing ignores values shorter than 8 characters, so a short token echoed in an error body would not be replaced. No connector's token or secret is that short, and the API repeats no input under `/v1/bridges`. | `src/redact.ts`, `redactSecretsInText`. | Accepted: the floor stops a short value from replacing unrelated text. |
| 9 | `listBridges()` returns one answer of at most `limit` bridges (500 at most); the route has no cursor. | `src/control.ts`, `listBridges`. | Documented; see SUGGESTIONS.md #5. |

Known issues, technical debt and review decisions, each tied to the code and the test that shows it.

## Fixed

- **Secret scrubbing matched spellings, not decoded values** (recorded 2026-11-08, CodeRabbit on #89 and #109; fixed 2026-11-08). A JSON error body is now scrubbed once parsed, every string and key, numbers before parsing ([`src/redact.ts`](src/redact.ts) `redactSecretsInJson`, `redactSecretsInJsonNumbers`; [`src/control.ts`](src/control.ts) `scrubbedJsonBody`), so no JSON spelling decodes a secret back. A body that is not JSON has no escapes to decode: it is scrubbed as text, every secret and every JSON spelling of it in one pass (`secretSpellings`), so overlapping occurrences go together. What is left: a text body that spells a secret in a way JSON does not (percent-encoded, say) is not recognised. Tests: [`test/browser-login.test.ts`](test/browser-login.test.ts), [`test/home-link.test.ts`](test/home-link.test.ts).
- **`usualForm()` was outside the source-bound parity gate** (fixed 2026-11-03). [`src/language-matching.ts`](src/language-matching.ts) and its CLDR tables ([`src/language-matching-data.ts`](src/language-matching-data.ts)) decide which tag [`src/intents.ts`](src/intents.ts) retries a listing with, but no capability in [`contracts/sdk-parity.json`](contracts/sdk-parity.json) declared them, so a change there passed the gate unreviewed. The `listing` capability now declares both and [`test/usual-form.test.ts`](test/usual-form.test.ts).

## Notes

- **Two connect defaults, one documented** (2026-11-03). `ThalovantClient.connect()` and `close()` budget 6,000 ms ([`src/client.ts`](src/client.ts) `normalizeConnectTimeout`), as the docs site says; each transport's own `connect()` defaults to 20,000 ms ([`src/transport-core.ts`](src/transport-core.ts), [`src/transport-mqtt.ts`](src/transport-mqtt.ts)) but the client always passes its own budget. The 0.3.0 CHANGELOG entry had claimed 20 s for `connect()`; corrected under Unreleased.
- **Secret key names are matched exactly** (recorded 2026-11-08, CodeRabbit on #109). `isSecretKey` ([`src/redact.ts`](src/redact.ts), `SECRET_KEY_NAMES`) lowercases a key, drops `_` and `-`, and looks it up in a fixed list. A credential under a name the list lacks, such as `id_token` or `session_token`, stays in the default `asObject()` view and in debug output. No record the SDK reads carries either today. The list is exact on purpose, so that reference fields such as `apiKeyRef` stay visible (#31). A name is added when a record gains one.
- **Published typings are not checked in CI.** `stripInternal` removes `@internal` declarations from the emitted `.d.ts`; a clean-consumer type-check with `skipLibCheck: false` passed on 2026-11-03 and again on the 0.10.0 tarball on 2026-11-08, but `publish.yml` only smoke-tests the ESM import.

- Error bodies are scrubbed of SDK-sent secrets, in their JSON-escaped spellings too, before they are parsed: `redactSecretsInText` in [`src/redact.ts`](src/redact.ts), applied by `apiError` in [`src/control.ts`](src/control.ts). Tests: [`test/home-link.test.ts`](test/home-link.test.ts).

## Open

None recorded.

**Managed hub recovery.** The recovery path accepts only a matching request ID with the explicit interim flag. It never sends a second command.
