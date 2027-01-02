# Changelog

## 0.13.19 — Unreleased

**Two defaults change: a `ws://` link to a hub on another machine is refused, and a web page no longer keeps its Noise key after the tab closes. `getProfile()` is new.**

What may break for you:

- **`ws://` to another machine.** `connect()` rejects with `ThalovantCleartextRefusedError`, a kind of `ThalovantConnectionError`, before anything is sent: "Refusing ws:// to <host>: the access key would travel unencrypted. Use wss://, or set allowCleartext: true if you trust this network." The access key is part of the URL, so on `ws://` anyone on the path could read it. `localhost`, 127.0.0.0/8 and `::1` still work. Use `wss://`, or pass `allowCleartext: true` on a network you trust.
- **Web pages must pair again after the tab closes.** The Noise private key and the keys derived from the password moved from `localStorage` to `sessionStorage`. A reload keeps them; a new tab has a new key, and the hub refuses it (`ThalovantClientKeyRejectedError`) until the connection is paired again. A page that must stay paired calls `setNoiseKeyPersistence("persistent")` before its first connect, which is the old behaviour: any script on the page's origin can then read the key.
- **The old `localStorage` entry is removed** on the first connect. The tab that connects first takes that key over and goes on working; other tabs make their own. Set `"persistent"` before you ship this version if your users must stay paired: once removed, the entry is gone when that tab closes.
- `HubSession.run()` rejects with that error at once, where it retries other connection errors, and a question does not wait for the link. A session warmed in the background says nothing until you call `run()` or `ask()`.

New:

- `allowCleartext` on the `ThalovantClient` constructor, `fromIdentityFile()`, `fromConfig()`, `fromEnv()` and `HiveMindWSSTransport`.
- `ThalovantCleartextRefusedError`, with the `host` that was not dialled.
- `setNoiseKeyPersistence("session" | "memory" | "persistent")`, `noiseKeyPersistence()` and the type `NoiseKeyPersistence`. Node accepts the call and keeps its key file.
- `ThalovantControlPlane.getProfile()` and the type `AccountProfile`: the signed-in account, as the Python SDK's `get_profile()`.

Tests: `test/cleartext-refusal.test.ts`, `test/browser-noise-storage.test.ts`, `test/account-profile.test.ts`. They were written on a machine that may not build: their first run is the pull request's CI.

## 0.13.17 — Unreleased

**On Node, a hub that is gone without a word is noticed within about half a minute.** When a hub lost its power or a router forgot the connection, `HubSession.connected` went on saying true, and what was sent meanwhile was lost, until a question went unanswered.

- The WebSocket link asks the hub for a sign of life (a ping) after 20 seconds with nothing heard. If nothing at all comes back within 10 seconds, the link ends like one the hub dropped: waiting calls reject, and `HubSession.run()` dials again.
- Nothing to change in your code, and no setting. Your hub sees one small frame every 20 seconds on a quiet link.
- A program that keeps the event loop busy does not lose its link by it.
- An upload that keeps a slow line busy for more than 10 seconds can: see `AUDIT.md`.
- **Not in a browser:** a page cannot send a ping. MQTT and HTTPS polling are unchanged.

Tests: `test/ping.test.ts`.

## 0.13.16 — Unreleased

**`HubSession.run()` connects again as soon as the computer wakes up or changes network.** The link is gone then, but nothing says so: it was found out when the next question went unanswered, and what the hub said meanwhile was lost. In tests on one computer a new link took 1 to 3 seconds after a new network, and about one after a sleep. A question under way is not cut; the link is replaced after it. With no link, a wait between attempts ends at once.

Read first:

- `run()` looks every 2 seconds at the addresses the computer goes out from. Nothing is sent. Another address, a renewed temporary IPv6 one or a VPN included, replaces the link once.
- A sleep of less than 20 seconds on the same network is not noticed. This SDK sends no ping of its own, so a link that such a sleep broke is found out when the next question goes unanswered.
- A web page cannot see its address. There the browser's `online` event stands for a new network. In a hidden page only a sleep of more than 80 seconds counts, because a browser holds its timers back for up to a minute.
- Not measured over HTTPS polling and MQTT. There the hub, or whoever reads the MQTT status topic, can for a while take the old link for the new one: see `AUDIT.md`.

Also:

- The close of an old link holds up a new dial for a quarter of a second at most, and goes on in the background. `HubSession.close()` waits for it.
- An old link that fails to close no longer ends `run()`. The next attempt closes it again, on the retry ladder.
- A WebSocket that this side closes is cut after 2 seconds when nobody answers. It kept the process alive for up to 30.
- New: `LinkSupervisor.moved()`, for a program that keeps its own link with it.
- `HubSession.reply()` already went out while a question waits. One that fails now says so at once instead of after the question, and leaves the link to that question. One whose link the session closes before the hub is known to have it now rejects; it resolved.
- An MQTT client that is closed no longer connects again to send its "offline". That could replace the "online" of a newer link.

Tests: `test/moves.test.ts`, `test/browser-smoke.test.ts`, `test/sent-means-accepted.test.ts`.

## 0.13.15 — Unreleased

**One question, one deadline.** From the automated review comments still open on merged pull requests.

What may change for you:

- `HubSession.ask()` with a `timeoutMs` now ends on time. Before, the wait for the session's other calls and the first dial were not counted, so the call could take much longer. You may see `ThalovantTimeoutError` where the call used to end late. Without a `timeoutMs` the 12 seconds still start when the session's earlier calls are done, but a dial that takes longer than that now ends the call.
- `HubSession.close()` no longer waits for a dial that hangs. A link that still comes up is closed as soon as it does, so your `connect` function can finish after `close()` has resolved. If closing that late link fails, nobody is told; calling `close()` again tries it once more and reports it.
- `signal` now ends the wait for the session and for the dial at once.

What was wrong, and is fixed:

- **A question that ran out of time in line could still be sent, and took the link down.** `ask()` rejected at its deadline while the question stayed queued behind another message, and it was written later. The session also closed the healthy connection. Now such a question is never written, and the link stays up for the others. With a `transport` of your own this holds until the question is handed to it; after that a timeout does not prove that it was not sent.
- **Two recovery windows in a row.** A question may wait 6 seconds for a dropped link. The session and then its client each counted their own. It is one window now.
- **A question could be sent after that window** when another message held the link. The time is checked again just before the first byte. A `signal` that aborts at the moment the other message ends withdraws the question at once.
- **A wait that ended forgot a newer connection.** If the link had come back inside the window and dropped again, the next question failed at once instead of waiting.
- **A redial that hangs** is given up after one window, as in the Python SDK (thalovant-python-sdk #131): the next question does not spend another window on the same dial.

- **A `timeoutMs` that is no duration** (such as `-1`) could be replaced by a good one after a reconnect, and the question was sent. It is refused.
- **Redaction cuts only `user:password@`**, by the same rules as the Python SDK (thalovant-python-sdk #135). Characters right after the `@` stay, `mqtt:/alice@example.com` is shown as it is (the `@` is in the path there), a URL behind a control character is read, and a password that holds a backslash is cut whole. A selected endpoint is printed without it too; its fields and its JSON are unchanged.
- **A blank port in an identity** was refused or hid the others (`{ defaultPort: "", port: 5681 }`). The first of `default_port`, `defaultPort`, `port` and `hub_http_port` that is filled now counts, in this order, which is the Python SDK's; all blank is 5679. `fromEnv()` likewise skips a blank environment variable (`THALOVANT_HUB_HTTP_PORT=""` hid `THALOVANT_DEFAULT_PORT`). An identity with two different ports may therefore get another one than before.

Tests: `test/question-deadline.test.ts`, `test/parity-0-14-2.test.ts`.

## 0.13.14 — Unreleased

- **A send no longer reports success on a link the hub refused.** `emit()`, `reply()`, `sendUtterance()`, `sendAction()`, `sendCode()`, `propagate()`, `escalate()` and `broadcast()` on `ThalovantClient` (and so the same calls on `ThalovantConversation` and `HubSession`) resolved as soon as their frame was written. After an XX handshake that is too early: this client's key travels in the last handshake message, a hub that accepts it says nothing, and a hub that pinned another key closes the link. The frame was written, the call resolved, and the close arrived after nobody was looking. Seen with the Python SDK on a real hub: an identity file copied without its key folder, `sent` printed, nothing on the hub's bus. Ports thalovant-python-sdk #134 (its `docs/sent-means-accepted-porting.md`).
  - These calls now reject with what the hub said: `ThalovantClientKeyRejectedError` (it names `keyFolder` and `otherKeyFolder`) when the hub refused this client's key, `ThalovantHubRefusedError` for any other refusal, and `ThalovantConnectionError` when the link closed some other way before the hub had confirmed the session. The message is never written a second time.
  - Resolving now means the message was written **and** the hub holds the session. It still does not mean the hub acted on it: a hub can take a message and drop or deny it without a word, and a refusal that arrives later than 750 ms after the handshake is not seen. Over MQTT, and with a `transport` of your own, there is no close to read, so nothing more is known there than before. A call the caller cuts short with `close()` resolves at once, without the hub's confirmation, when its message was written and no refusal had arrived; a refusal already read is still thrown, and so is the error of a write that failed. A call cut short with its `signal` rejects with `AbortError`, on the same condition; the message is already written by then.
  - **Cost.** None on a link opened with KK (every connection after the first with a key), on a link older than 750 ms, on one the hub has already sent something on, over HTTPS polling or over MQTT. On a WebSocket link just opened with XX (first contact, or a key the hub has not pinned) the first of these calls resolves 750 ms after the handshake (`REFUSAL_SETTLE_MS`) unless the hub sends something first. The message itself goes out at once. A refusal sent as a close frame with no status is handed over by the socket only when the hub ends the connection; the call waits for it, 10.75 s at the very most, then rejects with a connection error.
  - A write that lost the race against the hub's close failed with `HiveMind WSS transport is not connected.`; it is now the typed refusal, and `connectionInfo()` records `refused` and `clientKeyRejected` for that link (it recorded neither).
  - A close the hub sent inside the window and this client read after it (the program held the event loop, or the socket handed the close over late) is a refusal too: the rule follows the order of events, not this side's clock.
- **`checkHealth()`, and `confirmed` in the health snapshot.** `healthcheck()` cannot wait, and right after an XX handshake it reported `connected: true, handshakeComplete: true` for a link the hub was about to close. `TransportHealth` gains `confirmed`: whether the hub is known to hold the session (KK, a frame from the hub, the link kept for 750 ms, or HTTPS polling); `false` while that is still open and whenever no session is up; `undefined` for a transport of your own. Over MQTT a broker relays no close, so `confirmed: true` there says only that the handshake completed. `await client.checkHealth(timeoutMs?, signal?)` connects if needed, waits for the hub's side and returns the snapshot; it rejects with `ThalovantClientKeyRejectedError` or `ThalovantHubRefusedError` on a refused link, returns a snapshot that is not up for any other drop, and returns `confirmed: false` with the reason in `lastError` when the verdict could not be had. Same cost as above: 750 ms the first time a key is used against a hub over a WebSocket, nothing afterwards.
- **`intents()` and the other inventory calls say the refusal.** They send their request through `emit()`, so on a link the hub refuses they now reject with the same refusal when the close is read, where they waited out their deadline and rejected with `ThalovantTimeoutError`. On a link the hub keeps their timing is unchanged: the hub's reply ends the wait.
- Not changed: `connect()`, `connectWithInfo()`, `ask()`, `query()`, `waitForEvent()` and `HubSession.run()` keep their timing. `connect()` on a WebSocket still resolves before the hub's verdict, and `ask()` on a refused link still ends with a timeout; see `SUGGESTIONS.md`.
- Tests: `test/sent-means-accepted.test.ts` (the fake hub reads the client's frames before it closes; a hub that closes at once hides the fault on a loopback socket). The parity record acknowledges reference `afabee10879a` (thalovant-python-sdk #134) beside the current `3d1da709c8ed`.

## 0.13.13 — Unreleased

- By default, `ask()` waits 12 seconds. If a managed hub confirms it queued this question during recovery, the client allows up to 45 extra seconds once, without resending. A silent hub gets no extra time. Set `timeoutMs` for a fixed deadline. With an explicit deadline, set `waitForRecovery: true` only if you also want that extra time.

## 0.13.11 — Unreleased

- **A question waits for a connection that dropped.** When the link was up and went down, `ThalovantClient.ask()` (`src/client.ts`, `src/question.ts`) waits for it to come back (at most 6 seconds, never past the caller's own timeout) and then sends the question, instead of failing it at once. The same when the link dies before the first byte of the question is written. A question of which any part may have reached the hub is never sent again, so a command cannot run twice. A hub that was never reached, a refused key and a changed hub key still fail at once. Same rule as the Python SDK (thalovant-python-sdk #130) and the Thalovant Mini. Tests: `test/question-over-a-dropped-link.test.ts`.

## 0.13.10 — Unreleased

- **Redaction reads the authority by scheme.** A backslash ends the authority only for a special scheme
  (`http`, `https`, `ws`, `wss`, `ftp`, `file`, or none written): `https://user:pw@host\path@x` keeps its host
  (it became `https://x`), and `mqtt://user:pw\@host` is cut like the reference cuts it. The copy without tabs
  and newlines only locates the credentials and the cut is made in the original text, so a newline in the path
  and a tab in the scheme stay as written (they were removed). The spellings the URL parser accepts without any
  slash (`https:user:pw@host`) still go through `new URL`. Found by CodeRabbit on thalovant-rust-sdk #108.

## 0.13.9 — Unreleased

- **Redaction also reads the spellings the URL parser accepts without `//`.** When the fast path finds no
  `user:password@`, `redactUrlUserinfo()` falls back to `new URL`: `https:/user:pw@host`, `https:\\user:pw@host`
  and a tab inside the scheme lose their credentials too (0.13.8 left them; found by CodeRabbit on #123).

## 0.13.8

Ports thalovant-python-sdk 0.14.2 and its two follow-ups (#124, #126). The reference digest is now `1c4d9d53a07d` (Python main at 4c1bf61); `docs/0.14.2-porting.md` there is the brief. Two of its six changes were already in Node, one more is a test only.

- **`detail` reads `message`.** `ThalovantApiError.detail` (and `ThalovantAdmissionFailedError.detail`) is the body's `detail` string, else the `detail` string inside an object `detail`, else the body's `message`, else the `message` inside an object `detail`; each must hold a non-whitespace character. The intercom refusals (`urgent_scope_required`, `intercom_urgent_busy`, ...) carry their sentence in `message`, so `detail` was `undefined` for them. A `detail` sentence still wins.
- **`fields` follows the reference.** A `fields` list at the top of the body wins **even when it names nothing** (it used to fall through to the list inside `detail` when empty); only without a list at the top is the list inside an object `detail` read; else empty.
- **An intercom error keeps no `input` or `ctx` member.** On every route under `/v1/hubs/{id}/intercom`, every member named `input` or `ctx` is removed from the error body, at any depth, before the message, `detail` and `problem` are made (`withoutMembers()` in `src/redact.ts`, applied in `apiError()` of `src/control.ts`). The API already leaves them out of an intercom 422; this keeps them out if its error handler regresses (security review L5). Text the API wrote into `detail` or `message` is not matched and stays. Other routes keep the whole body in `problem`.
- **`asObject()` without secrets keeps the host as written.** `redactUrlUserinfo()` (`src/redact.ts`) now cuts only `user:password@` from the authority, as Python's `_redact_credentials` does after #124 and #126. Before, it parsed with `new URL()`: a value that did not parse (`https://user:pw@host:99999`, `https://user:pw@:8443`, `https://user:pw@[::1/x`) was returned **with the password**, and one that did parse was rewritten (`wss://host` came out as `wss://host/`, a default port was dropped). A scheme-less `//user:pw@host` reference is cut too, in the raw `hub`, `client` and `selected_endpoint` records, in `default_master` and in the data-plane endpoints (which used a third copy of the same logic, now removed from `src/protocols.ts`). A URL with no userinfo keeps its exact spelling, and `asObject({ includeSecrets: true })` is unchanged. **Visible change:** a redacted URL no longer gains a trailing slash (`wss://hub.example.com`, not `wss://hub.example.com/`).
- **Already as Python now does, now pinned by tests:** an API that never answered raises `ThalovantApiUnreachableError` with no `cause` (the transport error, which can hold the request and an announcement's text, is dropped); a native sign-in callback is matched to its redirect URI by scheme, host, port and path (`codeFrom()` compares `URL.host`, so a default port written out or left out is the same). Tests: `test/parity-0-14-2.test.ts`.
- `test/api-error-vectors.json` is re-vendored byte for byte (eight new cases, `fields` in every expectation); `test/api-error-vectors.test.ts` records `fields`, and `contracts/conformance-results.json` is regenerated with `npm run record-conformance`.
- The parity record acknowledges `1c4d9d53a07d` (the newest Python reference); the previous digests stay listed.

## 0.13.4 — Unreleased

An ask the hub finishes without speaking, which is how "stop" ends, has an error of its own. Ports thalovant-python-sdk#119 (its `docs/no-reply-porting.md`; Python 0.14.1).

- `ThalovantNoReplyError` (a `ThalovantTimeoutError`, so existing handlers keep working): `ask()` rejects with it when the hub marked the request handled (`ovos.utterance.handled`) with no speech and no failure event, and `query()` when the query completed (`hive.query.complete`) that way. The messages are unchanged.
- `HubSession` keeps its link on it, as on a refusal. Before, every such ask closed the hub connection and the next call built another, and whatever the hub sent in between was lost.
- A hub that never says it finished is never "no reply". With no speech and no failure event, the deadline is still a plain `ThalovantTimeoutError` ("Hub did not finish handling the utterance within Nms." / "Hub did not finish the query within Nms."), and a plain timeout still drops the link. As before, `ask()` without the end marker returns the speech it got or throws the failure the hub sent, and `query()` without `hive.query.complete` times out even after speech.
- Shared cases: `test/no-reply-vectors.json`, vendored from the Python SDK and run by `test/no-reply-vectors.test.ts`; part of the `refusal` parity capability.

## 0.13.2 — Unreleased

A create result no longer prints its credentials. Found by installing 0.13.1 from npm: `JSON.stringify(result)` and `console.log(result)` of `createClientIdentity()` printed the access key and password (the result is a plain object, so `identity`, `hub` and `client` were serialized as they are), although `asObject()` redacts. No exported signature changes.

- `BootstrapIdentityResult` has non-enumerable `toJSON()` (the redacted `asObject()`), `toString()` and a `util.inspect` hook, so `JSON.stringify(result)`, `console.log(result)`, `String(result)` and a template string show `[redacted]` for `identity`, `hub` and `client` secrets. `result.identity.accessKey`, `result.client` and `asObject({ includeSecrets: true })` return the real values on request. The members are not enumerable: a spread or `Object.keys` is unchanged.
- `asObject()` (and so the display forms) also strips `user:pass@` from URLs inside the raw `hub` and `client` records, such as a data-plane endpoint.
- The object `beginNativeSignIn()` returns hides `verifier` and `state`, and the `state` in its URL, from `console.log` and `String()`. `JSON.stringify` and the fields are unchanged, so an app can keep the attempt until the browser comes back.
- Security hardening: upgrading from 0.13.1 is advised; 0.13.1 stays published. The connector ids named in the docs are `jellyfin` and `music_assistant`.
- Unchanged by design: `JSON.stringify(identity)`, `JSON.stringify(apiToken)` and `JSON.stringify(deviceAuthorization)` keep their secrets, because that is how an app stores them (their `console.log` and `String()` redact). Evidence: `test/connector-connections.test.ts`.

## 0.13.0 — Unreleased

Home bridges and the rules around links. Every addition is new API and safe against the current one: it depends on thalovant-api #521, which is not deployed yet, and against an API without it every new field is simply absent. Ports thalovant-python-sdk 0.13.0 (reference digest `8687c8429e28`; its `docs/home-link-porting.md`, section "connector-connections (0.13.0)", is the brief). No shared vectors: `test/connector-connections.test.ts` mirrors the Python cases.

- **`CONNECTION_TYPE_CONNECTOR`** (`"connector"`): a home bridge, a second link kind next to `home_assistant`. Name what it serves in `spec: { connectors: ["music_assistant"] }`; the SDK does not validate the ids, the API does.
- **Credentials come from the platform.** An `apiKey` or `password` in the spec is ignored by the API; the identity is the one in the answer's `initial_identify`. An answer with none that is not a replay keeps the old fallback.
- **Replay.** A create answered from an earlier request with the same `idempotencyKey` (header `Idempotent-Replayed: true`, or a `replay` marker with `code: "idempotent_replay"`) carries no credentials. `createClientIdentity()` now rejects with `ThalovantCredentialsNotReplayedError` (`client` is the resource without credentials, `clientId` its id) and never returns an identity the SDK made up. `BootstrapIdentityResult.replayed` is always false on a result you hold. (Not the intercom header `Idempotency-Replayed`.)
- **`serves`** on the create result: `serves` (`devices`, `count`, `warning`; undefined for other kinds and from an older API) and `servesWarning` (null when there is none).
- **Typed errors**, by status and code, read at the top of the problem or inside an object `detail`: `ThalovantConnectionTypeUnavailableError` (422 `connection_type_unavailable`, `reason`; a kind of `ThalovantUnsupportedConnectionTypeError`, so existing handlers keep working), `ThalovantConnectorsInvalidError` (`reason`, `known`), `ThalovantOwnerOnlyBesideLinkError` (three 403 codes, `linkClientId`), `ThalovantHubScaleOutBreaksLinksError` (`links`), `ThalovantIdempotencyKeySpentError` and `ThalovantPrivateHubOnlyError` (`settings`). A code the SDK does not list is an ordinary `ThalovantApiError`. The codes are exported as `ConnectionProblemCode`.
- Version: 0.12.0 is already published to npm, so this is the next minor.
- The `connector-connections` parity capability is recorded (required); the evidence hashes of `src/control.ts` and `src/errors.ts` in the other entries are refreshed (both changed additively), and the Python reference digest is acknowledged beside the existing ones.

## 0.12.0 — Unreleased

Intercom. Every addition is new API. Ports thalovant-python-sdk 0.12.0 (reference digest `69badc4fb072`; its `docs/intercom-porting.md` is the brief).

- Review fixes (CodeRabbit, PR 112, second round). `announce({ wait: true })` races each status read against its deadline, so a `fetch` or an answer body that ignores the abort signal cannot hold the wait past `waitTimeoutMs`. A 403 that names `urgent_scope_required` is `ThalovantUrgentScopeRequiredError` even when it also says "Insufficient scopes". The docs say what the API does: `intercom:send` implies `intercom:read` (`wait` needs no further scope), a repeat call with the same key and no `wait` returns the stored announcement and its id without a status read, a constant key replays or is a 409, and `cancelAnnouncement` is open to the owner, a manager, a plain member, an administrator and an impersonated session.
- **Announce-only text spoken aloud on a hub's speakers**, through the routes under `/v1/hubs/{hub_id}/intercom`: `announce(hubId, { text, targets, priority, repeat, lang, idempotencyKey, wait, waitTimeoutMs, pollIntervalMs })`, `getAnnouncement()`, `listAnnouncements(hubId, { limit, cursor })`, `listIntercomSpeakers()`, `updateIntercomSpeaker()` (only what is passed is sent; `room: null` clears the room), `getIntercomSettings()` and `setIntercomSettings()` on `ThalovantControlPlane`. Scopes: `intercom:read`, `intercom:send`, `hubs:write` for settings and speakers. **Not a certified safety system**; the platform never stores the text. Named `announce` and `*Intercom*` because the mesh already has an `intercom` frame.
- Models in the new `src/intercom.ts` (`IntercomSettings`, `IntercomSpeaker`, `IntercomPolicy`, `Announcement`, `IntercomDelivery`, `AnnouncementList`, `IntercomTargets`, `IntercomRepeat` ...), snake_case like the chat apps models; every status is open. The text (1-280 characters counted as code points, trimmed, no control characters), the targets (exactly one of all, speakers (at most 50), rooms, groups) and the repeat (urgent only, 1-10 times, 5-120 seconds) are validated before anything is sent. `wait: true` polls a `sending` announcement and returns the latest answer on timeout; its polls use `intercom:read`, which `intercom:send` implies, validates `waitTimeoutMs` (finite, not negative) and `pollIntervalMs` (finite, above zero) before the POST, sleeps abortably on `signal`, and bounds each status read by the deadline. A poll can fail after the announcement was accepted: reuse the `idempotencyKey` to retry. A bare string as a target list and a non-boolean or missing `dnd.enabled` are refused instead of being split into characters or sent as `false`. The package root exports the public models and limits explicitly; the request builders and readers of `src/intercom.ts` stay internal.
- New errors, all `ThalovantApiError`: `ThalovantIntercomDisabledError` (`intercom_disabled`), `ThalovantHubUnreachableError` (502 `hub_unreachable`; the text may or may not have been spoken: read the announcement before sending again; the same `idempotencyKey` replays the failed record) and `ThalovantRateLimitedError` (any 429).
- Intercom, contract amendment 2 (client-side security review; ports Python's `docs/intercom-porting.md`). `cancelAnnouncement(hubId, announcementId, signal?)` stops an urgent announcement that is still `sending` (`POST .../announcements/{id}/cancel`, `intercom:send`): it resolves with the announcement, status `cancelled`, and an optional `hub_confirmed` (`false` when the hub could not confirm; absent on every other answer); a 409 `not_cancellable` is the typed `ThalovantNotCancellableError`. The status type gains `cancelled`. `ThalovantHubUnreachableError.announcementId` carries the id of the `failed` record the API stored for a 502. Hub, speaker (client) and announcement ids that are empty, `.`, `..`, or hold `/`, `?`, `#`, a backslash or a control character are rejected before any request (they were percent-encoded; dot segments were not rejected). This SDK sets no request timeout: the docs say to give `announce` a `signal` of at least 20 s. README, FAQ and QUICK_FACTS use a fresh `crypto.randomUUID()` idempotency key per announcement and say that the same key replays the stored result without sending (a replayed `failed` stays `failed`), that a deliberate second send needs a new key, and to read the announcement after a 502; the wording no longer says "nothing listens" or that the text is "never stored" without scope.
- Intercom, the final API (platform security review; ports thalovant-python-sdk's final intercom round, reference digest `69badc4fb072`). **Scope `intercom:urgent`**: an urgent announcement (`priority: "urgent"`, so every `repeat`) needs it in addition to `intercom:send`; without it `ThalovantUrgentScopeRequiredError` (403 `urgent_scope_required`, a kind of `ThalovantAuthError`) before anything is spent. **Speakers** gain `kind`, `can_play` (a connection that cannot play speech is listed but cannot receive: `ThalovantNotASpeakerError`, 422 `not_a_speaker`, `kind` or `notSpeakers`) and `policy_synced` (on the PATCH answer; the list has its own, and `unavailable_reason`, which can now be `platform`). `updateIntercomSpeaker` accepts only `receive`, `room`, `groups` and `dnd`; any other key, also inside `dnd` and `quiet_hours`, is a `RangeError`. **Typed errors and the `IntercomProblemCode` constants** for `urgent_scope_required`, `intercom_urgent_busy` (`ThalovantUrgentBusyError`, a kind of `ThalovantRateLimitedError`, `scope`), `skill_not_installed`, `not_a_speaker`, `reserved_name`, `hub_locked`, `impersonation_not_allowed`, `too_many_targets` (`matched`), `intercom_unavailable` (`reason`; a kind of `ThalovantIntercomDisabledError`), `intercom_disabled_platform` (a kind of it too), `intercom_not_configured`, `managed_client` (`refusedClientRefs`); `ThalovantNotCancellableError.announcementStatus`. A code decides the kind whatever the status (`hub_unreachable` and `not_cancellable` no longer need 502 and 409). **Validation before any request, as the API does it**: the text is NFC-normalised and trimmed the way the API trims, 1 to 280 code points, with no `<` or `>`, no control, bidirectional or other invisible format characters (zero-width joiner and non-joiner allowed), no lone surrogates, private-use characters or separators (it replaces the control-character check; an error never echoes the text); quiet hours that are switched on need a valid IANA timezone (at most 64 characters, spelt as the database spells it) and `start !== end`, and any given timezone is checked; a target list holds at most 50 names of 1 to 64 characters (was: speakers only); `lang` is a language tag; `idempotencyKey` is at most 128 printable ASCII characters. **`announce`** answers `replayed` (the response header `Idempotency-Replayed: true`, kept after `wait`) and each delivery its `detail` code (`DELIVERY_DETAIL_CODES`). Scope constants `INTERCOM_READ_SCOPE`, `INTERCOM_SEND_SCOPE`, `INTERCOM_URGENT_SCOPE`. The models gain fields (`IntercomSpeaker.kind`/`can_play`/`policy_synced`, `IntercomSpeakerList.policy_synced`/`unavailable_reason`, `IntercomDelivery.detail`, `Announcement.replayed`): code that builds these objects itself must add them. The docs say what `delivered` means (the hub handed the speech over; no playback receipt), that the platform switch ships off, and the real stop controls.
- The `intercom` parity capability is recorded (required), and the other capabilities' evidence hashes for `src/control.ts` and `src/errors.ts` are refreshed: both files changed only by this addition.

## 0.11.0 — 2026-11-08

Browser sign-in, and a chooser between it and device login. Every addition is new API; device login and `completeNativeSignIn()` are unchanged. Ports thalovant-python-sdk#113 at 39e31d8 (reference digest `6dfb3bb31ac7`).

- **`browserLogin({ scopes, deviceName, openBrowser, timeoutMs, prompt, signal, openUrl })`** on `ThalovantControlPlane` signs a person in through the browser on this machine: the OAuth authorization code grant with PKCE (S256) on a loopback redirect (RFC 8252). The SDK reads where to send the browser from `GET /v1/auth/native/config`, listens on `127.0.0.1` on a port the system picks, opens the consent page without waiting on the browser, and prints its address as well (`Opening your browser to sign in to Thalovant. If it does not open, visit:`, or `To sign in to Thalovant, visit:` with `openBrowser: false`; a `prompt` takes the print's place). It then waits for the browser to come back to `http://127.0.0.1:<port>/callback` and exchanges the code at the configuration's `token_endpoint` with exactly `code`, `code_verifier`, `client_id` and `redirect_uri`, once. The browser that approves hands the code to this computer's `127.0.0.1`, so a sign-in link sent to someone on another computer delivers nothing to the sender, which a device code, read off one screen and typed in anywhere, cannot promise. A forwarded callback port or another user of the same computer can still complete one.
  - The listener answers only `GET /callback`; anything else is a 404. A callback carrying another sign-in's `state`, two, or none, is a 400 and the wait goes on; so is a request head it cannot read or one over 16 KiB. The state is compared in constant time. The first callback with the right state is accepted and the port stops listening.
  - The tab is told whether the sign-in worked once it has: `Signed in to Thalovant. You can close this tab.` or `Sign-in was not completed.`, a page that loads nothing, sent with `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `Content-Security-Policy: default-src 'none'` and `X-Content-Type-Options: nosniff`.
  - The token is kept exactly as a device login's: `accessToken` and `tokenId` are set from the answer, and `revokeApiToken()` revokes it, idempotently. It resolves with the token answer, `ai_disclosure` included, as `loginWithBrowser()` does.
  - A denial rejects with `ThalovantDeviceLoginDeniedError` and no answer within `timeoutMs` (default 300000) with `ThalovantDeviceLoginExpiredError`, both with no `statusCode`. A refused exchange is a `ThalovantApiError` with the api-errors fields (`400`, `detail` `invalid_grant`); an answer that is not a JSON object with an `access_token`, an unusable configuration, and any other `error` from the consent page are a `ThalovantApiError` with no status. An API without browser sign-in answers the configuration 404.
  - An API URL that is neither https nor loopback is refused before anything is asked or opened (`TypeError`, as `completeNativeSignIn()` refuses it). The code, the verifier, the state and the token never appear in an error, even when the API echoes the request back. `signal` cancels the sign-in and closes the port.
- **`interactiveLogin({ method, scopes, deviceName, openBrowser, timeoutMs, signal, openUrl })`** chooses the sign-in. With `method: "auto"` (the default) it signs in through the browser when the machine can show one and the API offers it. Otherwise it uses a device login, whose code can be approved from any browser: over SSH, in CI, on Linux without `DISPLAY` or `WAYLAND_DISPLAY`, or against an API that does not offer browser sign-in yet. `"browser"` and `"device"` force one. Once the browser has been opened, its outcome stands: a denied or expired browser sign-in never becomes a device login. `timeoutMs` defaults to each method's own (300000 and 900000), and `signal` cancels either.
- `src/native-auth.ts` gains the pieces browser sign-in is made of, each run against the shared vectors: `browserAuthorizationUrl()`, `loopbackRedirectUri()`, `newState()`, `NativeSignInConfig.fromResponse()`, `canOpenBrowser(env?, platform?)`, `defaultDeviceName()` (`thalovant-node-sdk on <hostname>`), `SDK_CLIENT_ID`, `LOOPBACK_CALLBACK_PATH`, `DEFAULT_BROWSER_LOGIN_TIMEOUT_MS` and `MAX_DEVICE_NAME_LENGTH`. `LoginMethod`, `BrowserLoginOptions` and `InteractiveLoginOptions` are the new types.
- The listener is `src/loopback.ts` (`node:net`). In a browser bundle, `package.json`'s `browser` map swaps in `src/loopback.browser.ts`, so no Node builtin reaches it: there `browserLogin()` refuses (a web page cannot listen on a port) and `interactiveLogin()` uses the device login.
- Device login keeps its shapes, defaults and behaviour: `loginWithBrowser`, `beginDeviceLogin`, `pollDeviceLogin`, `describeDeviceLogin` and `revokeApiToken`. Internally its poll loop can now be cancelled, which only `interactiveLogin()`'s `signal` uses.
- Parity: the `browser-login` capability is recorded, run against `test/browser-login-vectors.json` (119 cases, vendored byte for byte) and recorded in `contracts/conformance-results.json`; every case's digest matches the Python reference's. The acceptance record keeps the current reference digest `57c7e71f6456` and adds the candidate `6dfb3bb31ac7` for the rollout.
- The README's quick start signs in with `interactiveLogin()`, and a "Sign in" section describes both methods.
- The final contract (thalovant-python-sdk#113 at 39e31d8, after its review):
  - No control-plane request leaves the API's origin (scheme, host and port): one that would, such as a path of `/https://elsewhere.example/x` or `/elsewhere.example:443/x` once its leading slash is stripped, is refused with an error with no status. This holds for every request, not only the exchange.
  - A `token_endpoint` with a colon anywhere, or a `%` not followed by two hex digits, makes the configuration unusable, so `auto` falls back to a device login before anything is opened.
  - An `authorization_endpoint` must be openable: port 0 or one above 65535 is unusable, and so is a host that is not a bracketed IPv6 literal, an IPv4 address (required when the last label is numeric) or ASCII labels of letters, digits and inner hyphens (`xn--` for an international name; at most 253 characters; no `%`, `_` or empty label).
  - A callback `error` keeps only RFC 6749's seven codes; anything else, the state included, becomes null.
  - Only a missing `deviceName` gets the default. An empty one is left out of the URL, and `interactiveLogin()`'s device login then sends no `client_name`.
  - The accepted tab waits until the sign-in ends, with no 60-second deadline of its own; the exchange's 10-second bound and closing the listener keep that wait finite.
  - A `HEAD` answer carries the headers and no body.
  - The exchange's answer is scrubbed of the code, the verifier and the state wherever they occur, however short, before its message is built, in one pass, longest first, never inside a `[redacted]`; the error is a new one with no cause.
  - Every answered connection is drained before it closes: its write side is shut, then what the browser still sends is read and dropped for at most 2 seconds and 1 MiB, so that a reset does not take the answer with it. A browser that keeps sending past those bounds can still see a reset.
- Review follow-ups (CodeRabbit on #110):
  - The configuration request and the exchange keep their 10-second bound even against a `fetch` that ignores its signal, or an answer whose body never ends; a late answer is let go unread.
  - Scrubbing replaces overlapping secrets together (a short code overlapping a verifier takes the verifier with it), replaces a secret that begins with `[redacted]`, replaces a number that spells a secret before parsing can round it, and cuts a body nested deeper than 64 levels, so the error keeps its status. `completeNativeSignIn()` takes its code and verifier out of an error wherever they occur, and a refused device-token poll's `problem` is scrubbed of the device code however the body spelt it.
  - `close()` waits, within its 1-second grace, for the accepted connection's drain; a `HEAD` gets no body on a 400 either; an opener that rejects after a cancel leaves no unhandled rejection.
  - A JSON error body is scrubbed of the secrets the SDK sent once it is parsed, in every string and key (and a number that spells one), so no JSON spelling (`\u0063`, `\/`) decodes a secret back into `problem` or the message. Replacing spellings in the text could cut a `\u` escape in front of a secret in two and leave the body unparsed; a body that is not JSON keeps the text pass. Elsewhere a secret under 8 characters is replaced where it stands alone (no letter or digit beside it). This covers every `ThalovantApiError` built from an answer, not only browser sign-in.
  - The configuration request and the code exchange are each bounded at 10 seconds, as the reference bounds every request, which is what bounds the accepted tab's wait. One that runs out, or whose answer breaks off, is a `ThalovantApiUnreachableError` with no status; `interactiveLogin()` falls back to a device login from one at the configuration.
  - A leading U+FEFF stays part of a callback value, as in the reference. A sign-in cancelled while its port was bound or its challenge made shows and opens nothing.
  - `interactiveLogin()` refuses a `NaN` or negative `timeoutMs` for either method, and both calls refuse a `prompt` or `openUrl` that is not a function, before anything is sent. Its `signal` also ends a device login whose opener never returns; `loginWithBrowser()` still waits for its opener as before.

## 0.10.0 — 2026-11-03

Chat apps: a hub owner connects a chat network to a hub and the hub answers there. Telegram and Discord are offered; Matrix, Mattermost and Twitch are in beta. The owner routes under `/v1/bridges` are now methods of `ThalovantControlPlane`. Every addition is new API; the one change to something that existed is the new `fields` member on `ThalovantApiError`.

- **Connectors and allowance.** `listChatAppConnectors()` returns each `ChatAppConnector`: its copy in English and French, its settings form (`config_schema`), the secrets it needs, what a chat id looks like (`targets`, with `lowercase` and `strip_prefix`), its options, helpers and whether it is `offered`. `getBridgeNetworks({ hubId })` returns the networks offered and the owner's `BridgeAllowance` (`limit`, `used`, `remaining`, `can_create`; a Free plan allows none).
- **Bridges.** `createBridge({ hubId, connector, token | secrets, settings })`, `getBridge()`, `listBridges({ hubId, ownerId, limit })`, `updateBridge(id, { allowed, requireMention, sessionScope, paused, settings }, { etag })`, `replaceBridgeToken()`, `replaceBridgeSecrets()`, `listBridgeChats()`, `sendBridgeTestMessage()`, `getBridgeAvatar()` (the image bytes and content type) and `deleteBridge()`. `createBridge()` takes exactly one of `token` and `secrets` and refuses anything else before sending; it sends `connector`. `updateBridge()` sends only the members set, and `If-Match` only when an `etag` is given. Pausing is `paused: true`, resuming `paused: false`.
- **Models.** `Bridge` (with `status`, `hold`, `connector`, `settings`, `secrets_set`, `invite_links`, `operation`), `BridgeChatList`, `BridgeTestResult`, `BridgeAvatar` and the rest keep the API's snake_case names, as `HubSkill` does. Every enumeration (`BridgeState`, `BridgePhase`, `BridgeStatusReason`, `BridgeHoldReason`, `ChatAppStatus` ...) is open: a value the API adds later is kept as sent.
- **`SecretValue`.** A token or secret travels in a `SecretValue`, whose `String()`, template strings, `JSON.stringify`, `console.log` and `util.inspect` all print `[redacted]`; `reveal()` is called only to build the request body. Plain strings are accepted and wrapped at once. A value the API (or anything in between) echoed back is scrubbed from the error, and no request body for these routes reaches an error message.
- **`ThalovantApiError.fields`.** The names of the settings or secrets a refusal is about (`bridge_settings_invalid`, `bridge_secrets_invalid`, `bridge_url_*`), read from the problem's `fields` at its top or inside an object `detail`; strings only, never values, empty when absent. A 402 and a 403 `plan_limit` are still `ThalovantPlanError`, a 401, 423 and 403 `Insufficient scopes` still `ThalovantAuthError`, and a 429 still carries `retryAfterSeconds`.

## 0.9.9 — 2026-10-11

- `intents()` lists in one of the hub's own languages when the language asked has no sentences there. A hub loads its `lang` and `secondary_langs` (en-US and fr-FR on most public hubs) and lists nothing under any other tag, so on 2026-10-11 a phone set to Spanish, Japanese or German saw an empty "What you can say" on every public hub, even though the hub answered those people in its own language. After the usual-form retry, `ovos.intent.list` is now asked once with no `lang`, which names every language the hub loaded. The inventory lists in the closest of them and `listedIn` (`listed_in` in `asObject()`) says which one: the same language in another region first, then the hub's own language (from the session on the hub's reply), then the language with the most sentences, the first listed on a tie. A hub that cannot answer leaves the result as it was. `nearestHubLanguage()` is exported.
- Fallback skills come from `ovos.skills.list`, the skills a hub loaded with the capabilities each declared: a row declaring `fallback`, in the hub's own session (`default`, empty or absent), in skill id order. `ovos.skills.fallback.list` was added in ovos-core #951 and reverted in #988 the same day, so no hub ever answered it; every inventory spent 1.5 s waiting on it and reported fallbacks as unknown, and skills with no intents, such as Daily Desk's memory skill, never appeared. The old query is no longer sent (its constants stay exported). `HubFallback.priority` is now `null` when read from a hub, because no runtime serves an order and this SDK will not make one up; the constructor's `priority` is optional. Connections need `ovos.skills.list` on their allow-list; until then fallbacks stay unknown, as before. Ports thalovant-python-sdk#105 (reference digest `5b973a65ab58`).
- Correction to the 0.3.0 entry below: `ThalovantClient.connect()` (and `close()`) default to a 6,000 ms budget, as the [Node SDK docs](https://docs.thalovant.com/developers/sdks/node/) say, not 20 seconds. The 20-second default that entry announced is the transports' own `connect()` (`HiveMindWSSTransport`, `HiveMindHttpTransport`, `HiveMindMqttTransport`), and the client passes its budget to the transport, so it is reached only by calling a transport directly. The first handshake no longer needs the longer budget: since 0.3.2 the Noise PSK is derived in WebAssembly and cached across connections. No behaviour changes.
- Tests: the `includeSecrets` round-trip checks compare with `assert.deepStrictEqual`, so a secret coerced to another type (`0` for `"0"`, `null` for `undefined`) fails them.
- The `listing` parity capability now declares `src/language-matching.ts`, `src/language-matching-data.ts` and `test/usual-form.test.ts`, so the source-bound gate notices a change to `usualForm()` or its CLDR tables; it did not before, although `intents()` retries with it. `usualForm()` itself is unchanged: it compares bytes, not languages, so `usualForm("en-US")` is `"en-us"` (the manifest is keyed lower case) and only a tag already spelled exactly as its usual form returns `undefined` (#84). No package change. A CodeRabbit follow-up of #84.

## 0.9.8 — 2026-10-11

- `intents()` asks the language's usual form when the first listing has no sentences, not only when it is empty. The Pop Culture hub lists five Source Scout keyword intents under `en-CA` (that skill registers keyword vocabulary in 63 regional tags) and 141 intents with sentences under `en-US`, so a phone in Canada was shown five names. The usual form is now asked whenever the first listing has no enabled template row, and taken when it has one, or when the first was empty. A listing with a template row is still asked once, keyword names are never traded for other names, and a retry that times out or is refused keeps the first listing's names (it fails as before only after an empty first listing). Ports thalovant-python-sdk#103.

## 0.9.3 — 2026-09-30

A skill may now positively claim a reply the pipeline itself would still call fallback-tier. `ThalovantReply.claimed` treated every fallback-stage reply as "nothing matched," because OVOS's own fallback priority band (`match_low`, 90-101) puts a skill that vocabulary-gates its own narrow answers in the same tier as the fleet's generic catch-all -- the pipeline id alone cannot tell them apart. Seen live: `thalovant-skill-home` genuinely turned a light off from the fallback tier, and a satellite listening without a wake word read the reply as unclaimed and stayed silent.

- A skill's own `speak` event may set `data.meta.thalovant_claimed = true` (`thalovant-skillkit`'s `speak_to`/`emit_speech` already thread a `meta` object onto that message, so this is additive to something already there). `replyClaimMetadata()` now checks for a literal `true` under the new `THALOVANT_CLAIMED_META_KEY` constant, read only from that skill's own `speak`/`ovos.utterance.speak` event, before falling back to the existing pipeline-tier substring rule.
- Opt-in and additive: a reply whose skill never sets the key -- the fleet's own generic catch-all included -- is judged exactly as before this change. Only a literal boolean `true` counts; `false`, a string, a number or the key missing are all inert. The check runs only after the existing handled/ok/no-failure gate, so it can never turn a failed or unhandled reply into a claimed one -- it only ever turns a would-be `false` into `true`.
- Caught in review before this shipped further: `hasAssertedClaim` originally scanned every event this reply collected, not only the skill's own speak, so a correlated `ovos.utterance.handled` carrying the same meta shape could wrongly assert a claim the skill never made (CodeRabbit, PR #90). The scan is now restricted to `EVENT_SPEAK`/`EVENT_OVOS_UTTERANCE_SPEAK`, never the wider media-events set. The reference digest moves again (`50d65c1596a9` → `841f3bbeec23`), both kept in `contracts/sdk-parity.json`'s `reference_digests` during the coordinated rollout.
- Vendors the Python reference's eight new `reply-claim-vectors.json` cases (asserted claim on a fallback reply, the unasserted generic-catch-all shape, false/non-boolean assertions, a second-event assertion, a failed reply an assertion cannot rescue, an intent-reply no-op, and a correlated non-speak event whose assertion must be ignored); the sixteen pre-existing cases are unchanged. All 24 recorded the same as the reference's.

## 0.9.1 — 2026-09-28

Sign in as a registered app, keep an identity's Noise key beside its file, and tell a hub refusing this client's own key from any other refusal. Every addition is new API; nothing that existed changes shape.

- **A registered app.** `beginDeviceLogin()` and `loginWithBrowser()` take `clientId`, sent as `client_id` only when given: `HOME_ASSISTANT_CLIENT_ID` (`thalovant-home-assistant`) makes the approval screen show the platform's own name for Home Assistant as verified, and approving it again replaces the token it already holds instead of counting a second one against the plan. An id the API does not know is refused with 400 `unknown_client` and the api-errors fields.
- **What the approver sees.** `describeDeviceLogin(userCode)` reads `GET /v1/auth/device/codes/{userCode}` into a new `DeviceLoginRequest`: `scopes`, `clientName`, `clientId`, `clientVerified` -- true only when the app named its `clientId` -- `deviceName` and `expiresAt`. An unknown, expired or answered code is a 404.
- **The hub refusing this client's key.** hivemind-core pins the first Noise key a connection presents and closes the link, before sending anything, the moment an XX handshake shows it another. That close -- or over HTTPS polling a 401 or 403 while the last handshake frames go out, or on a poll right after -- is now `ThalovantClientKeyRejectedError`, a `ThalovantHubRefusedError` (so code that catches a refusal still catches it) whose `keyFolder` names the folder this client's key is in and `otherKeyFolder` where another program reading the same identity likely keeps its own. No handshake can recover from it, so `HubSession.run()` stops on it at once, and `LinkSupervisor` gives up on the new `client_key_rejected` outcome. After KK the same close stays a plain refusal: a hub can only complete KK with the key it pinned. `connectionInfo()` carries `clientKeyRejected`, `keyFolder` and `otherKeyFolder`.
- **A hub that has spoken has accepted the credentials.** A close with 1000, 1005 or 1008 within 750 ms of the handshake is a refusal only while the hub has sent nothing that decrypts under the new session's keys: any frame counts, a chunk or binary frame included. `closeRefuses()` takes `afterAuthenticatedFrame`. A WebSocket close is judged after the frames that arrived before it are read, and a send that fails because the hub closed the socket no longer decides the verdict first.
- **Where the Noise key lives.** An identity read from a file -- `ThalovantIdentity.fromFile()` and `fromConfig()` keep the path as `sourcePath`, never serialized or compared -- keeps its Noise key and hub pins in that file's folder unless `noiseStateDir` names another, so every program that reads the file presents the same key. A file in `~/.config/thalovant` changes nothing. For a file elsewhere, the first connect copies -- never moves -- the key and pins from `~/.config/thalovant`, only when that key has a pin for the hub it reached, so no device gets a new key and is locked out. The pins go first and the key last, and a copy that fails fails that connect rather than going on with a key of the client's own, so the next connect copies again; a folder the process cannot write falls back to the shared one. Browsers keep `localStorage`.
- **Secrets stay out of errors in every spelling.** A secret the SDK sent is scrubbed from an error body as sent, JSON-escaped (a `"`, `\` or control character in it), and with non-ASCII `\u`-escaped in either case, before the body is parsed. A refused device-token poll scrubs the device code from the message and from `problem`, which it did not.
- **Binary frames are bounded.** A compressed part of a WIRE-1 frame inflates to at most 32 MiB (`MAX_INFLATED_BYTES`); one that would inflate further, or is truncated, is refused rather than allocated or read as far as it goes.
- Declares the parity contract's new `link-carriers` capability, run against the Python reference's `link-carrier-vectors.json` through the real HTTPS-polling and MQTT transports, and re-records the four changed vector files: 159 recorded cases across nine files, every one and every file digest the same as the reference's.

## 0.9.0 — 2026-09-27

Link Home Assistant, or any home controller, to a hub: sign in on the device, create a connection of the `home_assistant` kind, wait for the hub to admit it, and answer its requests on the data plane. Every addition is new API; nothing that existed changes shape.

- **Device sign-in one step at a time.** `beginDeviceLogin()` returns a `DeviceAuthorization` to show a person, and each `pollDeviceLogin()` is one request that resolves with an `ApiToken` -- kept on the control plane as `accessToken` and the new `tokenId` -- or rejects with `ThalovantDeviceLoginPendingError` (its `interval` already five seconds longer, for good, after a `slow_down`), `ThalovantDeviceLoginExpiredError` or `ThalovantDeviceLoginDeniedError`. A 2xx answer that is not a JSON object has no status, as one without a token has none. A config flow can show the code and poll on its own schedule; `loginWithBrowser()` still runs the whole loop, now rejects with the same classes and keeps `tokenId` too. `revokeApiToken()` revokes the token the SDK signed in with (and never forgets a token a sign-in installed while the revoke was on its way), and a 401 on a token's own revoke counts as revoked: it already was. Revoking again then sends nothing, until the next sign-in. Every sign-in -- device, password (`login()`) or native -- now replaces `tokenId`, so a later password sign-in can no longer send its token to revoke the device token's id. A verification URL with credentials, no host or another scheme is refused, and neither the device code nor the token is printed by `console.log`, `util.inspect` or an error. `HOME_ASSISTANT_SCOPES` is what a link asks for. An empty scope list is left out of the request, in `loginWithBrowser()` too: the API answers `[]` with a 422, and a missing field asks for its default.
- **Connections of a kind.** `createClientIdentity(hub, { connectionType })` sends `spec.connection_type` and requires the answer to repeat it: an API that made an ordinary satellite instead has that connection deleted before the call rejects with `ThalovantUnsupportedConnectionTypeError`, as a 422 about the field does. Only the problem's `detail` and `code` and each validation error's `loc` and `msg` decide that, never the spec a validation error echoes back as its `input`, so a 422 about any other field stays an ordinary error. The result now carries `clientId`, `connectionType` and the `operation` that admits it. `getClient()`, `listClients()` and `deleteClient()` are new; a delete sends `If-Match`, reads the etag when none is given, retries one 412 and counts a 404 as deleted.
- **A class for each refusal.** Every control-plane call now rejects with `ThalovantAuthError` for a 401, 423 or 403 `Insufficient scopes`, `ThalovantPlanError` for a 402 or 403 `plan_limit`, and `ThalovantAlreadyLinkedError` (with `clientId`) for a 409 `home_assistant_already_linked`. All are `ThalovantApiError` with the same message, `statusCode`, `code`, `detail` and `problem` as before.
- **Admission.** `waitForAdmission(result, { timeoutMs, pollIntervalMs, signal })` follows the create's operation for the ninety seconds a hub takes. `ThalovantAdmissionTimeoutError` answers `instanceof` for both `ThalovantConnectionError` and `ThalovantTimeoutError`, because the connection may still be admitted later; `ThalovantAdmissionFailedError` carries the operation's `errorCode`, or -- when the API refused the wait itself -- its `statusCode`, `code`, `detail` and `problem`. A 401 or 403 passes through as the API's own error, and an API out of reach as the new `ThalovantApiUnreachableError` (a `ThalovantApiError` the control plane now throws whenever a request got no answer; a refused redirect stays the plain error). Every poll read is bounded by what is left of the wait, and the timeout's message ends "it may still admit it later". A `links.self` on another origin -- scheme, host and port -- than the API's is never fetched. A 429 is ridden out no sooner than the wait it names -- the problem's `retry_after_seconds`, else `Retry-After`, else `RateLimit-Reset`, the API's rate limiter's only word -- and one that asks for longer than the wait has left ends it at once as a timeout. Every `ThalovantApiError` carries that wait as `retryAfterSeconds`.
- **Answering the hub.** `answerHomeRequests(clientOrSession, handler)` answers every `thalovant.home.request` at most once with a `thalovant.home.response`, sent as a reply that keeps the request's routing, and never after the hub's 10 s counted from the request's arrival (`hubTimeoutMs`): the handler gets its bound or what is left, the reply's sending what the handler left, and a reply still queued at the bound is withdrawn -- `client.reply()`, `client.emit()` and `session.reply()` take a `signal`, and the transports check it before encrypting, so a withdrawn frame never moves the session's nonce. `answerHomeRequest()` resolves with what it sent, or undefined when there was no time. The SDK answers for a handler that throws (`failed_to_handle`), runs past its bound (`timeout`, 9 s by default) or answers outside the contract (`unknown`), at the deadline whether or not the handler returns; the handler gets an `AbortSignal` for when the SDK stops waiting. Speech goes out as plain text by the portable rules: real markup removed, then numeric references, the five XML entities and `&nbsp;` decoded (`decodeReferences()`) and nothing else, then runs of Unicode White_Space collapsed. `client.reply()`, `session.reply()` and `replyContext()` turn any message's route round (OVOS-MSG-1 §5.2); a request with a destination and no source gets a reply with no destination.
- **A kept link.** `HubSession.run({ signal })` keeps the link by the session policy until `close()`, noticing a drop within a second. A close within `settleSeconds` (0.75) of the handshake is read as the hub refusing the credentials, and refusals count as "not admitted yet" for the new `refusalGraceSeconds` (600) before `run()` rejects with the new `ThalovantHubRefusedError`. `HubSession.forIdentity()`, `connected` and `onStateChange()` are new. A session's reply goes out at once on a live link rather than behind an ask in progress. A hub whose Noise key is not the pinned one ends `run()` at once with the new `ThalovantHubKeyChangedError` (a `ThalovantConnectionError`). The rules are exported as `closeRefuses()` and `LinkSupervisor` (whose `HubSessionPolicy` is the session's, as before).
- **Refusals on the wire.** A WebSocket upgrade refused with 401 or 403, an HTTP `/connect` refused the same way, and a close with 1000, 1005 or 1008 during any step of the handshake now reject as `ThalovantHubRefusedError` (a `ThalovantConnectionError`, as before), and so does a Noise handshake that fails to authenticate -- a password the hub does not hold. A refused KK handshake is followed at once, inside the same connect, by one XX handshake on every carrier -- after a Noise answer that does not authenticate (WSS, HTTP and MQTT), a refusing close (WSS), or any request answered 401 or 403 during the exchange (HTTP), which is now a refusal too: only XX can tell a changed password from a changed hub key, and it is not a downgrade, since the pin is still checked -- before this client's message 3, so an impostor never receives its static key. A hub static key that contradicts the pin now rejects as `ThalovantHubKeyChangedError`. `connectionInfo()` reports the `closeCode` of a link the hub closed and whether it was a refusing one, judged by the close's own time: within 750 ms of the handshake.
- `new ThalovantControlPlane(apiUrl, { fetch })` sends every request with a caller's `fetch`.
- A hub that closes the link between the end of the handshake and `connect()` returning is reported at once -- as a refusal when its code says so -- instead of `connect()` waiting out its whole budget and reporting a timeout.
- `stripSsml()` removes only real markup, in linear time whatever the text holds (one pass from the end finds where a tag scanned from each position would close): a tag is `<` or `</` followed by a letter, then everything to the next `>` outside a quoted value, plus comments and processing instructions. It used to take any `<` to the next `>`, so "5 < 6 and 7 > 3" lost its middle, in display text as well as in home answers.
- Slashes are trimmed from URLs and paths in one linear pass. The `/\/+$/` and `/^\/+|\/+$/g` patterns the control plane, identity and endpoint helpers used backtrack polynomially on a long run of slashes that is not at the end (CodeQL js/polynomial-redos); the new public entry points made those reachable from more places.
- Declares the parity contract's four new capabilities -- `device-login`, `connection-kinds`, `connection-admission` and `home-link` -- run against the Python reference's vectors: each HTTP case served by a loopback peer and checked request by request, and each home-link answer also sent end to end over a real WSS + Noise link, where the hub reads the reply's route off the wire. The link-keeping vectors run too: the pure close rule and supervisor, and real handshakes against a loopback hub that records the patterns it sees. All 105 recorded cases digest the same as the reference's.

## 0.8.7 — 2026-09-26

- `ThalovantApiError` carries what the API said, not only the line built from it. `problem` is the whole error body parsed, when it is a JSON object; `code` is its machine-readable code; `detail` is its sentence whole, exactly as sent. The message was the only place any of this reached a caller, and it is cut at 160 characters: a `platform_image_required` refusal names every image each refused key may be instead, which is longer than that, so the list a caller needed was the part cut off -- and `refused_images`, `allowed_images` and `allowed_repositories` never reached anybody at all. The same held for every structured refusal, `plan_limit`'s `resource`, `limit` and `used` included. The message itself is unchanged, and still never repeats a value the body echoed back from the request.
- `code` and `detail` are also read from inside a `detail` that is itself an object -- FastAPI's own envelope, which the API's Problem+JSON handler normally lifts.
- `problem` is not enumerable, so `console.log(error)`, `util.inspect` and `JSON.stringify` of the error leave out whatever the body echoed from the request; `error.problem` still reads it. Credentials the SDK generated and sent are replaced with `[redacted]` in `problem` and `detail`, as they already were in the message.
- Passing `problem` alone to the constructor derives `code` and `detail`; an explicit `code` or `detail` wins. An error built the old way has all three undefined.
- Declares the parity contract's new `api-errors` capability, run against the Python reference's `api-error-vectors.json`: thirteen responses, from the image and plan refusals the API sends to a body that is HTML, empty, or JSON that is not an object, each served by a loopback HTTP peer and read back through `getHub()`.

## 0.8.2 — 2026-09-18

- A refusal ends an `ask()` at once instead of letting it run to the deadline. The hub sends `hive.policy.denied` the instant it refuses, with no request id, and the correlation gate discarded it: the ask waited out its budget and a caller told somebody their hub "did not answer in time" about a question it had refused and explained. A denial with no request id is taken when it names the type this ask sent and this ask is the only utterance the client has out; with a second ask or a query in flight either could be the one refused, so neither takes it.
- `ask()` rejects with `ThalovantPolicyDeniedError` rather than a bare `ThalovantRuntimeError`, with `quota` -- `period`, `limit`, `used`, `resetAfter` -- when the refusal is a spent `intent_quota_exceeded`, and a message that fits the refusal rather than offering allow-list advice for a spent day or for `backend_unavailable`.
- An unmatched intent rejects with the new `ThalovantUnansweredError`: the hub understood and has nothing for it, which is not a failure.
- `allowed` holds only non-blank, trimmed strings.
- A fire-and-forget utterance -- `sendUtterance()`, `sendAction()`, `sendCode()`, or `emit()` of `recognizer_loop:utterance` -- counts as in flight for 10 s after it is sent, so a refusal of it cannot end an unrelated ask.
- `ThalovantUnansweredError.said` carries what the person said. Both event names put the input in the event's text; the old read of `reason`/`error` left it empty.
- A fire-and-forget utterance is recorded once the connection is up and immediately before the publish, so the grace window is not spent on a handshake; a connect that fails records nothing, and a publish that rejects keeps its record, because a transport can fail after the hub already holds the frame. The list is pruned as entries are added, so a client that only ever sends does not keep them for its lifetime.
- A refusal on a quota the hub sent no numbers for says a quota has run out, rather than claiming "all questions used".
- Quota counts are never negative and never past what a number holds exactly.
- Declares the parity contract's new `refusal` capability, run against the Python reference's `refusal-vectors.json`.

## 0.8.0 — 2026-09-16

- Carry the conversation between the turns of a named session. A hub keeps nothing for a named session -- OVOS-SESSION-2 §2.2 makes the orchestrator stateless for those -- so whatever a turn activated is discarded the moment it ends, and every follow-up fell past the converse pipeline to the fallback. `carryConversation()` and `CONVERSATION_SESSION_FIELDS` carry conversation state only, by allow-list: never `lang`, which would pin a bilingual conversation to whichever language it opened in.
- Speak the rest of the HiveMind protocol. `onHive(kind, handler)` listens to the five mesh kinds -- `broadcast`, `propagate`, `escalate`, `intercom`, `rendezvous` -- which used to fall off the end of the dispatch chain with no branch and no log line, and `propagate()`, `escalate()` and `broadcast()` send. A refusal is a disconnection rather than an error: a hub's HELLO says nothing about what a client may do, so nothing can check first.
- Receive binary frames. This is how a hub answers `speak:synth`: it renders the utterance and sends the audio back, so a client with no synthesiser of its own can still speak, and it is how a file arrives. `decodeHiveBinaryFrame` read the WIRE-1 header and then JSON-parsed the payload, so a frame carrying raw audio failed; it now reads the four payload-type bits and hands over the clip untouched, and `onBinary()` delivers it. Checked against `binary-frames.json` -- hivemind-bus-client's own encoder output, not a frame this SDK built for itself.

## 0.7.1 — 2026-09-13

- Expose advisory reply claim status and first-seen pipeline/skill identifiers, with shared conformance for fallback, mixed stages, legacy hubs and malformed stamps. Existing reply construction remains compatible.

## 0.7.0 — 2026-09-13

- Add managed hub sessions with persistent subscriptions, bounded background retry backoff, terminal close, and no automatic replay of admitted requests. Preferred-origin selection delegates address binding and failed-attempt cleanup to the transport builder.
- Add presentable skill/intent inventories, regional example selection, tri-state catalogue locale support, and private best-effort inventory caches. Explicit language order survives JSON serialization across SDKs; invalid cache records become misses.
- Match Python question detection, including unnamed-locale patterns and Unicode question marks, with shared executable conformance vectors.
- Require reviewed Python reference and consumer evidence in PR and publishing parity checks, with scheduled fresh-dependency conformance checks.

## 0.6.1 — 2026-09-12

- Refresh bundled listing rules to thalovant-languages 0.2.1, matching Python 0.6.8 across 270 languages. Preserve regional inheritance and the corrected French/Spanish trailing-word behavior.
- Regenerate public-reference cases for every shipped locale, including Spanish questions and French complete phrases.

## 0.6.0 — 2026-09-12

- Add locale-aware sentence listings, regional phrase selection, canonical slot examples and fuller phrase ranking, matching the Python 0.6.5 listing feature for supported locales.
- Ship generated thalovant-languages 0.1.1 rules. Custom `ListingRules` snapshots and explicit no-data rendering work in Node and browsers without filesystem access.
- Match OVOS locale distances, regional preferences and script boundaries using versioned langcodes CLDR tables.
- Preserve selected locale, compile question rules independently, and support optional question categories without requiring opener words.

## 0.5.1 — 2026-09-12

- Reject non-finite configuration values before JSON serialization can turn them into null. Guarded writes also validate unsafe integers in personas and overflowing numeric exponents in stored snapshots.

## 0.5.0 — 2026-09-12

- Refuse guarded merges with integers outside JavaScript’s safe range before writing, preventing silent rounding of untouched values.

- Match Python 0.6.3 request hints, location construction, ordered embedded audio replies, strict bounded hex decoding, and speakable intent examples with original phrase priority.
- Default runtime configuration updates to revision-guarded deep merges. Retry only HTTP 412 (three attempts maximum); fail before writing against older servers. Explicit replacement remains available. Merging now requires both hubs:read and hubs:write scopes, plus a paid plan.
- Add regression coverage for conflict preservation, retry limits, unsupported revisions, audio bounds, caller context preservation, and example ranking.

## 0.4.0 — 2026-09-12

- Add shared-runtime hub skill history with bounded limits.
- Correct hub skill documentation: changes affect every hub sharing the runtime group.

## 0.3.16

- Stop hub-skill operation polling before starting a read at or after the wait deadline, including an already-expired budget.
- Keep the accepted operation ID in poll-read and terminal-operation errors so callers can resume tracking the change. Preserve the sanitized API error as the cause of a failed read, without retrying the mutation or failed read or exposing unknown native error contents.

## 0.3.15

- Add hub-scoped skill management on the control plane: `listHubSkills`, `installHubSkill`, `updateHubSkill`, and `removeHubSkill` address one hub by id over `GET`/`POST /v1/hubs/{hub_id}/skills` and `PATCH`/`DELETE /v1/hubs/{hub_id}/skills/{skill}`. Listing resolves with a typed `HubSkillList` envelope (`hub_id`, `runtime_group_id`, `observed_at`, `source`, runtime phase and message, `data` rows with the requested, installed, observed, and latest versions, `update_available`, `active`, and a `state` of `pending`, `installed`, `failed`, `removing`, `drifted`, `quarantined`, or `unmanaged`). The writes resolve with a typed `HubSkillOperation` from the API's HTTP 202 (`operation_id`, `hub_id`, `runtime_group_id`, `skill`, `version`, `previous_version`, `state`); installing at another version performs an update. `wait: true` polls the operation every two seconds until it converges (`installed` or `removed`), rejects with `ThalovantApiError` carrying the operation's error when it fails, and with `ThalovantTimeoutError` after `timeoutMs` (default 120000). Listing needs `hubs:inspect`; the writes need `hubs:write` and a paid plan.
- Keep the RFC 7807 problem `code` of a failed control-plane request in the `ThalovantApiError` message, appended after the detail (for example `HTTP 409: Skill version already installed. (skill_version_already_installed)`), so callers can branch on `skill_version_already_installed` or `hub_without_runtime_group` without parsing prose.
- Export `HubSkill`, `HubSkillList`, `HubSkillState`, `HubSkillOperation`, `HubSkillOperationState`, `HubSkillInstallOptions`, `HubSkillUpdateOptions`, and `HubSkillWaitOptions`. Route paths and result types live in one block in `control.ts`.
## 0.3.14

- Require an actual usable definition before suppressing a describe timeout within or across batches. Empty or unknown-intent replies followed by silence now report the timeout; fully answered empty responses remain successful. Correlation and partial recovery with actual definitions are unchanged.

## 0.3.13

- Compare validated Noise pins by case-insensitive hexadecimal value without rewriting established bytes, strip normalized legacy crypto-key fields before bootstrap requests, and verify a clean public npm import in the publish workflow.

- Fail closed on corrupt, empty, or unreadable Noise identity and pin state. Serialize Node state transactions across processes with a bounded lock wait, preserving existing trust after failures. Browser coordination remains scoped to one page.
- Reject overlapping Ask request IDs and Query query IDs on one client before dispatch, without disturbing the active collector. Different wire namespaces remain independent.
- Retain usable nested API error details and redact additional normalized secret-bearing metadata keys from display output. Explicit persistence remains unchanged.
- Correct removed crypto-helper documentation, runtime-config replacement guidance, boolean query-option release notes, and the Node patch floor required by npm trusted publishing.

## 0.3.12

- Reject HTTP disconnect acknowledgments that also report `ok: false` or combine a known no-session error with extra fields. Keep admission ownership and replica affinity until cleanup is confirmed.
- Preserve compatibility with the exact one-field `Already Disconnected` and `Client is not connected` replies. Add five failing-before Noise lifecycle regressions covering contradictory acknowledgments and safe cleanup retry.

## 0.3.11

- Report HTTP disconnect refusals and invalid acknowledgments through `close()` and `waitForClosed()`. Retain the remote admission and replica affinity until cleanup succeeds, so a later close or reconnect can retry safely; failed cleanup remains visible in connection diagnostics.
- Preserve the original connection failure when its cleanup also fails. Sanitize native HTTP network and JSON parsing errors without exposing authorization URLs, response previews or raw causes.

## 0.3.10

- Add optional `AbortSignal` cancellation to `query` and conversation Query calls across connection admission, sending and reply collection. Cancellation remains `AbortError` after partial speech; queued callers leave the active connection owner intact.
- Preserve the first accepted cancellation, completion or hard failure when an admitted write later throws or rejects. Keep that write observed until it retires, remove collector listeners and timers, and never replay a cancelled application request.
- Apply the existing finite JavaScript timer-duration validation to Query. Ask and Query both recheck cancellation and their original deadline immediately before deferred publication.

## 0.3.9

- Return the first nonempty session ID from accepted runtime events in Ask and Query replies, falling back to the requested session when the hub omits it. Foreign and post-terminal events cannot supply reply metadata.
- Return completed Query replies immediately; its retained `replySettleMs` option no longer adds a delay after collection has already stopped. Ask keeps its bounded speech collection window.

## 0.3.8

- Apply one total deadline to Ask and event waits, including connection readiness, send waiting, delayed speech, and fragment settling. Preserve replies emitted just before readiness returns.
- Freeze Ask results on policy denial or explicit query timeout, preserving earlier partial speech and ignoring later events or write failures.
- Add optional `AbortSignal` cancellation to Ask, conversations, event waits, and `connect(timeoutMs, signal)`; queued cancellation leaves the active connection owner intact, and all collector timers/listeners are removed.

## 0.3.7

- Give routed queries one deadline across connect, send, response and optional settling. Keep intent misses provisional until completion or recovery; freeze completed and hard-failed queries, retain failed partial replies, and observe late sends without accepting later events.

- Validate browser-login URLs and open them without a Windows command shell, preventing verification URLs from being interpreted as commands.

- Reject control-plane redirects so 307/308 responses cannot forward password-login bodies to another origin. Require HTTPS for credentials except explicit loopback HTTP used in local development, and reject credentials embedded in API URLs.
- Verify redirect rejection against real HTTP servers for bearer and password requests, including zero requests received at the redirect target.

## 0.3.6

- Enforce one caller deadline through queued connection work, transport setup and authenticated readiness. Timed-out cleanup cannot hold the caller indefinitely, and replacement sessions wait for the retired connect and cleanup to finish. Closing cancels active and queued attempts, uses a bounded caller deadline, and exposes `waitForClosed()` to observe cleanup retained after timeout.
- Align intent discovery with Python: a silent listing can use engine manifests; discover fallback skills with a bounded optional probe, preserve unknown versus known-empty support, and expose `HubFallback`, `fallbacksKnown` and `mayAnswer(lang)`. Bare language strings are one tag.
- Ignore explicitly mismatched request IDs on policy denials and intent descriptions while retaining compatibility with replies that omit IDs.
- Exercise Node 20, 22 and 24 in CI, including package checks, dependency audit, real Noise transport regressions and browser bundle smoke.

## 0.3.5

- Validate the effective MQTT URL before handing credentials to MQTT.js. An explicit TLS flag upgrades `ws://` to `wss://` as well as `mqtt://` to `mqtts://`; plaintext and unsupported schemes fail closed.
- Use one MQTT connect deadline across broker connection, subscription, admission, Noise handshake writes, and online presence. Each broker reconnect gets a fresh deadline, and stale operations cannot replace the active deadline.
- Keep HTTP connect failure cleanup and waits for an earlier disconnect inside the original connect budget, preserving admission ownership when cleanup needs a later retry.
- Add deterministic regressions for stalled MQTT session steps, secure endpoint normalization, and bounded HTTP cleanup.

## 0.3.4

- Fix HiveMind v3 Noise negotiation on HTTPS and MQTT. HTTPS now retains replica affinity and uses encrypted binary endpoints; MQTT carries raw Noise frames and reauthenticates after broker reconnects. Both require TLS and reject legacy offers.
- Share persistent client keys and hub pins across runtime transports through `noiseStateDir`. Failed authentication preserves trusted server pins.
- Reset ephemeral keys and readiness on disconnect, reject pre-authentication application traffic, and serialize encrypted sends and receives, including chunked messages.
- Preserve custom `noiseStateDir` through every client convenience factory. Concurrent connection attempts share admission; cancelled operations and held chunks cannot alter a newer session.
- Clean up this transport's admitted HTTP session before retrying after poll/send failure, so r8 produces a fresh HELLO and Noise offer. Unconnected identity-inspection clients never disconnect a remote peer.
- Add HTTP and MQTT encrypted request/reply, XX-to-KK reconnect, concurrent chunking, rejected-offer, JSON-error, and tamper regressions.

## 0.3.0

- **Breaking.** `wss` connections now perform the HiveMind v3 Noise handshake,
  and only that. A HiveMind-core 5.x hub accepts no other key exchange, so this
  release requires one; against an older hub the connection is refused rather
  than downgraded. `Noise_XXpsk2_25519_ChaChaPoly_SHA256` on first contact and
  `Noise_KKpsk0_...` once the hub's static key is pinned, with
  `25519_AESGCM_SHA256` supported where a hub prefers it.
- **Breaking.** `ThalovantIdentity.cryptoKey` is gone, along with the whole
  `crypto` module (`encryptAsJson`, `decryptFromJson`, `encryptAsBinary`,
  `decryptBinary`, `runtimeCryptoKey` and their async variants) and the
  pre-shared handshake on all three transports. Hubs no longer issue a crypto
  key and v3 derives its pre-shared key from the `password`, so the field named
  a credential that no longer exists. `crypto_key` is still accepted and
  ignored when parsing an older identity file, and stays in the redaction lists
  so an older payload carrying one does not leak it. `https` and `mqtt` now
  rely on TLS for confidentiality, as they already did for everything the
  crypto key did not cover.
- New `noise` and `noise-store` modules: `derivePsk`, `canonicalJson`,
  `selectNoiseOptions`, `NoiseHandshake`, `NoiseSession`, and the state helpers
  `loadOrCreateNoiseKey`, `loadNoisePin`, `saveNoisePin` and `forgetNoisePin`.
  The Noise state machine is written out against the spec because no
  dependency-light JavaScript library implements these patterns; every
  primitive under it comes from the audited `@noble` packages, which are new
  dependencies and work identically in Node and in a browser bundle.
- Two pieces of state persist: this client's static X25519 key and the hub keys
  it has pinned. In Node they are `noise_key` and `noise_pins.json` beside the
  SDK config file, both `0600`; in a browser they live in `localStorage`. The
  `noiseStateDir` client option overrides the location.
- Trust on first use: the first hub key seen for a node id is pinned, and a
  later connection presenting a different key is refused with an error naming
  `forgetNoisePin`, rather than silently re-pinned. A failed `KKpsk0` handshake
  drops the stale pin, because `KK` needs each side to hold the other's key and
  the failure is as likely to mean the hub no longer has this client's.
- `HiveMindWSSTransport.remoteStaticKey` reports the hub's static key for the
  current session.
- `connect()` now defaults to a 20 second budget rather than 6, because the
  first handshake with a hub runs argon2id at 64 MiB.
- **Breaking.** `HiveMindMqttTransport.connect` now refuses a broker whose
  identity does not enable TLS. Removing the crypto key took the separate
  payload cipher with it, so TLS is the only confidentiality left on that hop;
  without it every message and the broker password would travel in the clear.
  Use an `mqtts://` endpoint, or set `tls: true` on the identity's `mqtt` block.
- **Breaking.** The HTTPS transport now refuses a `baseUrl` that is not
  `https://`. Removing the crypto key took the separate payload cipher with it,
  so TLS is the only confidentiality left on that hop, and the access key
  travels in the `authorization` query.
- `createClientIdentity` strips `cryptoKey` and `crypto_key` from a
  caller-supplied `options.spec` rather than forwarding them to `/v1/clients`.
  The generated-secret redaction covers only what the SDK mints, so a legacy
  value passed in by a caller could otherwise be echoed back inside a
  `ThalovantApiError`.
- Pin-file updates are serialized in-process and written through a temporary
  file renamed into place. The read-modify-write was previously unguarded, so
  two connections pinning different hubs at once could lose an entry, and a
  failed write could leave the file empty -- which reads back as "no pins" and
  would silently re-pin whatever key the next connection was offered.
- Messages larger than one Noise transport message are chunked at 65000 bytes
  and reassembled by the peer, with reassembly capped at 32 MiB. Sends are
  serialized so two callers cannot interleave a message's chunks: the cipher
  state nonce counter is strictly sequential. Any transport message that fails
  to decrypt, and any malformed chunk sequence, drops the session rather than
  the frame.

## 0.2.39

- `listIntents()` rejects with `ThalovantRuntimeError` when the hub answers `ovos.intent.list` with `ok: false`, instead of reading the missing `intents` key as an empty list. A refused listing is not an empty hub, and reporting it as no intents showed a person a device that can do nothing; the rejection carries the hub's `error` text. The engines' manifests stay the fallback for a policy refusal only, not for a listing the hub answered and failed. `describeIntent()` keeps returning an empty list for `ok: false`, which is a real answer: the hub does not know that registration. Reported by the Kotlin port's review.
- `ThalovantPolicyDeniedError.allowed` keeps only string entries. A number or a null in the hub's `allowed` list is not a message type, and stringifying one put `"3"` or `"null"` in front of an operator reading which types to allow. Reported by the Kotlin port's review.
- README: `intents(...)` needs `ovos.intent.describe` only when definitions are requested, which is the default; listing alone (`describe: false`) needs `ovos.intent.list` alone. The engine-manifest fallback is documented as what it is — reached only when the hub refuses `ovos.intent.list` and `fallback` is on — so the documented `source` and `denied` values stay correct; a refused `ovos.intent.describe` rejects either way.

## 0.2.38

- Add the intent inventory: `client.intents(languages)` reads the hub runtime's intent manifest (OVOS-INTENT-4 §10) over the client's own session and resolves to a `HubIntentInventory` — every intent each skill registered, per language, with the sentences a person says to reach it as the skill's locale files wrote them, `{slot}` placeholders included. No control-plane credential is involved. `client.listIntents(lang)` and `client.describeIntent(skillId, intentName, lang)` expose the two underlying queries (`ovos.intent.list` / `ovos.intent.describe`) as `IntentRegistration` rows and `IntentDefinition`s.
- Queries are correlated by `context.request_id` like every other request, and a reply delivered more than once is taken once. Describes are sent together and matched by request id, or by the definition's own `skill_id`/`intent_name`/`lang` for a hub that does not echo the id; a describe the hub never answers leaves that intent without sentences instead of failing the inventory. Language tags compare case-insensitively with `_` and `-` folded (`sameLanguage`), and `intents()` asks each language once, trimmed, in its first spelling.
- Add `ThalovantPolicyDeniedError` (a `ThalovantRuntimeError`), rejected at once from the hub's `hive.policy.denied` with `deniedType`, `code`, `reason` and the `allowed` list, instead of waiting for a timeout. `intents(languages, { fallback: true })`, the default, falls back to the engines' own manifests (`intent.service.adapt.manifest.get` / `intent.service.padatious.manifest.get`) when `ovos.intent.list` is refused; the result then carries names only, `source: "engine-manifests"` and `denied: ["ovos.intent.list"]`.
- A runtime that attaches each row's `definition` to `ovos.intent.list` when asked with `include_definitions` is used as such; one that does not is described row by row. An intent registered under both engines has two rows per language: the first row seen names its engine and the keyword row never erases the template row's sentences. On the fallback, the first engine to name an intent decides its engine (adapt is asked first). `hasPhrases` is true only when at least one intent carries at least one sentence.
- Describes go out in batches of at most 32 (`DESCRIBE_BATCH`), each batch its own subscription window, instead of putting every request in flight at once. A hub with 69 intents in two languages is 138 requests and, with every reply delivered twice, 276 inbound events, which overflows a bounded reply queue, bursts the hub, and makes a silent hub hold every request open; the per-batch deadline now fails after one batch instead. Windows are contiguous slices of the work, so a window that received nothing contributes nothing and the call fails only when no window produced a definition — a skill that stops answering loses its sentences instead of turning the whole inventory into a timeout, while a hub silent from the start still fails at the first window. Reported by the Rust port's review.
- New exports: `HubIntentInventory`, `HubSkillIntents`, `HubIntent`, `IntentRegistration`, `IntentDefinition`, `HubIntentSource`, `SOURCE_MANIFEST`, `SOURCE_ENGINES`, `sameLanguage`, and the event names `EVENT_INTENT_LIST`, `EVENT_INTENT_LIST_RESPONSE`, `EVENT_INTENT_DESCRIBE`, `EVENT_INTENT_DESCRIBE_RESPONSE`, `EVENT_ADAPT_MANIFEST_GET`, `EVENT_ADAPT_MANIFEST`, `EVENT_PADATIOUS_MANIFEST_GET` and `EVENT_PADATIOUS_MANIFEST`. No existing signature changed and the browser bundle is unaffected.

## 0.2.31

- `MqttBrokerCredentials` debug output now redacts `topic_prefix`. Since the 0.2.30 topic migration the prefix is `hivemind/<hub-id>/<access-key>` and embeds the access key that username redaction already hides, so in Node `console.log`/`util.inspect` and `toString()` (and template-literal/`String()` coercion) print `topic_prefix: [redacted]` instead of the raw value. The `includeSecrets` view (`asObject(true)`) and the `topicPrefix` field the transport reads are unchanged, so no wire behavior changes.
- `mqttTopicsForIdentity()` now validates `topic_prefix` before deriving topics. Surrounding whitespace is trimmed first, so a whitespace- or slash-only prefix still throws `MQTT credentials must include topic_prefix.`; a prefix containing an MQTT wildcard (`#` or `+`), a space, or a control character (code point below U+0020, which includes the MQTT-forbidden U+0000) now throws `MQTT topic_prefix contains characters that are not valid in an MQTT topic.` A `+` prefix would otherwise turn `<prefix>/out` into a wildcard subscription and make `<prefix>/in` an invalid publish topic. The check is a character scan, never a regex, so it cannot trip CodeQL's `js/polynomial-redos` rule.

## 0.2.30

- **BREAKING (MQTT data plane)**: migrate HiveMind MQTT topics to the `<topic_prefix>/in|out|status` scheme. Identity MQTT credentials now carry exactly `{ endpoint, username, password, topic_prefix, tls }`, where `topic_prefix` is the full plaintext base `hivemind/<hub-id>/<access-key>`. Publish requests go to `<topic_prefix>/in` (was `c2s`), subscribe replies to `<topic_prefix>/out` (was `s2c`), and retained presence to `<topic_prefix>/status`. `mqttTopicsForIdentity()` now requires a non-empty `topic_prefix` and derives the three topics by suffix; the retired `c2s`/`s2c`/`status` parsing, the `satellite_id`/hash derivation, and the explicit-topic reads are gone. The leading/trailing-slash trim on `topic_prefix` is a character scan, not a regex, so it does not trip CodeQL's `js/polynomial-redos` rule.

## 0.2.29

Security hardening release. No new endpoints or features.

- **BREAKING**: remove the admin analytics branch. `getAnalyticsOverview()` no longer accepts `admin` or `ownerId` and always calls `GET /v1/analytics/overview`; the `GET /v1/admin/analytics/overview` path is gone from the SDK. This SDK is for non-admin Thalovant customers, whose tokens can never use the admin route.
- `createClientIdentity()` result: the default `asObject()` now scrubs the raw `hub`/`client` records too, not just `identity`. The client record's `initial_identify` credential bundle, `initial_identify_token`, and secret-named keys (`apiKey`/`api_key`, `password`, `cryptoKey`/`crypto_key`, `accessKey`/`access_key`, tokens, and similar) are omitted unless you pass `{ includeSecrets: true }`, which still returns the raw records unchanged. The `result.hub`/`result.client` properties themselves are untouched.
- The default `identity.asObject()` view now also filters free-form `metadata`, dropping secret-named entries recursively (nested objects and arrays included), and strips any `user:pass@` userinfo from `default_master`, the data-plane endpoints, and the MQTT endpoint. The `includeSecrets: true` view keeps `metadata` and every URL verbatim, and the `identity.metadata` field the wire path reads is unchanged.
- `ThalovantIdentity`, `MqttBrokerCredentials`, and `ThalovantControlPlane` redact secrets from debug output: in Node, `console.log`/`util.inspect` (via `Symbol.for("nodejs.util.inspect.custom")`) print `[redacted]` instead of `access_key`, `password`, `crypto_key`, the MQTT broker credentials, and the control plane's bearer `accessToken`; `toString()` (and so template-literal/`String()` coercion) prints the same redacted form in Node **and** browsers. Browser devtools enumerate own properties directly, so `console.log(object)` there can still show the fields — browser code should log `identity.asObject()` or the `String(...)` form instead. No `toJSON` was added, so `JSON.stringify` persistence and the wire protocol are byte-for-byte unchanged, and `asObject(true)` still returns real values.
- Thrown `ThalovantApiError` messages no longer embed the raw HTTP response body (which can echo request secrets, for example `POST /v1/clients` validation errors repeating the sent spec). They keep the status plus a short, newline-stripped server detail bounded to 160 characters: structured JSON bodies contribute only a recognized string detail field, and unrecognized JSON is dropped entirely. `createClientIdentity()` additionally scrubs the apiKey/password/cryptoKey it generated out of any error text before it is thrown, before the length bound is applied, so an echoed secret cannot survive even inside a recognized detail string.
- `pollDeviceToken()` and `DevicePollOptions` are now marked `@internal` and stripped from the published type declarations; every other Thalovant SDK keeps the device-token poll internal. The method still exists at runtime and `loginWithBrowser()` is unaffected, but TypeScript consumers should use `loginWithBrowser()` instead.
- README: the "do not log" guidance now says the default `asObject()` is safe to log and that `asObject({ includeSecrets: true })` must never be logged.

## 0.2.28

- Add the hub provisioning surface, which was read-only until now: `createHub(payload, options)`, `updateHub(hubId, payload, { etag })`, `deleteHub(hubId, { etag })`, `releaseHub(hubId, options)`, `setHubRating(hubId, rating)`, `clearHubRating(hubId)`, and `getHubRuntimeCapabilities(hubId)`.
- Add the runtime group and skill surface: `listRuntimeGroups`, `getRuntimeGroup`, `createRuntimeGroup`, `updateRuntimeGroup`, `getRuntimeGroupConfig`, `updateRuntimeGroupConfig`, `releaseRuntimeGroup`, `deleteRuntimeGroup`, `installRuntimeGroupSkill`, and `uninstallRuntimeGroupSkill`.
- Add skill discovery, so callers can find what is installable instead of having to know a skill id: `listMarketplaceSkills(options)` reads the catalog, `listRuntimeGroupMarketplace(runtimeGroupId, options)` resolves that catalog against one group (desired state, observed state, and the plan's `installable`/`purchase_required` verdict), and `listRuntimeGroupInventory(runtimeGroupId, options)` reports only what the group is observed running.
- `PATCH` and `DELETE /v1/hubs/{id}` enforce optimistic locking, so `updateHub` and `deleteHub` take a **required** `etag` option and send it as `If-Match`; a stale *or missing* value is HTTP 412 and changes nothing. The runtime group routes read no `If-Match`. `createHub` sends an `Idempotency-Key` header, generated unless you pass `idempotencyKey`. To safely retry after an uncertain outcome, retain an explicit key before the first call and reuse that key with the same payload; a later call without it generates a fresh key and can create another hub.
- Plan and scope gates surface as the usual `ThalovantApiError`: the provisioning writes need a paid plan and `hubs:write` (HTTP 402 on the free plan, HTTP 403 without the scope), the ratings need `hubs:write` with no plan gate, and the three discovery reads are **not** paid-gated at all (`hubs:read` for the catalog, `hubs:inspect` for the two group reads) so a free-plan token can browse before upgrading.
- Unlike `getHubRuntimeCapabilities`, neither group read answers HTTP 409 when nothing is reporting; they return an empty `data` list with the provenance in `source`.
- New exported types: `HubPayload`, `HubWriteOptions`, `RuntimeGroupPayload`, `ReleaseOptions`, `RuntimeGroupListOptions`, `RuntimeGroupConfigOptions`, `RuntimeGroupSkillInstallOptions`, `MarketplaceSkillListOptions`, `RuntimeGroupMarketplaceOptions`, and `RuntimeGroupInventoryOptions`. camelCase options and payload keys map to the API's snake_case bodies and query params, and falsy boolean query options are omitted rather than sent as `false`; request bodies preserve explicit `active: false`. No existing signature changed and the browser bundle is unaffected.
- Document the provisioning walkthrough (discover skills, create a runtime group, create a hub, install a skill, release) and the skill discovery reads in the README, with the paid-plan and scope requirements per route.

## 0.2.27

- Derive every user agent from a single version constant. `src/version.ts` now owns `SDK_VERSION` and builds `USER_AGENT` from it; `DEFAULT_USER_AGENT` (data plane) and the control plane's default user agent are that one value. Both keep their names and their exact string values, and no runtime behavior changes. The new module imports nothing and reads no files, so browser bundles are unaffected.
- Add `test/version.test.ts`: every user agent must equal `ThalovantNodeSDK/<SDK_VERSION>` as derived (never a hard-coded literal), `SDK_VERSION` must equal the `version` in package.json, and no file under `src/` may hard-code a version inside a user-agent string. This closes the drift class that shipped a stale data-plane user agent in the Python SDK for four releases.
- Repository automation: `auto-release.yml` no longer rewrites the user agents in `src/constants.ts` and `src/control.ts`; it bumps `package.json`, `package-lock.json`, and `src/version.ts` only, and every literal replacement still fails loudly instead of silently matching nothing.

## 0.2.26

- Document the two HTTP 429 responses the control plane returns for token-authenticated calls: `token_rate_limited` (the plan's per-minute request rate, 60 requests per minute on the free plan) and `token_quota_exceeded` (the plan's daily or monthly call quota, reported in `quota`, `limit`, and `used`). Both carry a `Retry-After` header and a matching `retry_after_seconds`, `Retry-After` is authoritative, and the SDK does not retry automatically.
- Correct the CI token example: minted API tokens use the `tvpat_` prefix, not `thal_`.

## 0.2.25

- Add `controlPlane.loginWithBrowser(options)`: sign in through the browser device flow (`POST /v1/auth/device/authorize` plus `POST /v1/auth/device/token`), the sign-in path for accounts without a password such as Google sign-in. It prints `To sign in, visit <verification_uri> and enter the code <user_code>` (override with `prompt`), makes a best-effort attempt to open the default browser at `verification_uri_complete` (disable with `openBrowser: false`), and polls with `authorization_pending` and `slow_down` handling until the request is approved, denied, expired, or `timeoutMs` (default 15 minutes) elapses. On approval the returned durable scoped API token is stored on `accessToken` exactly like `login()`; `access_denied`, `expired_token`, and timeout reject with clear errors.
- Add `controlPlane.pollDeviceToken(deviceCode, options)` with injectable `sleep`/`now` for advanced integrations and tests.
- Browser opening is dependency-free and never fails the sign-in: Node spawns the platform opener (`open`, `start`, or `xdg-open`), web bundles use `window.open`, and any failure falls back to the printed URL.
- Document token authentication for CI and automation: pass a dashboard-minted API token to `new ThalovantControlPlane(url, { accessToken })` (for example from a `THALOVANT_API_TOKEN` environment variable); no login call is needed.

## 0.2.24

- Browser support: the SDK now runs in browsers behind a bundler. The control plane (`login`, `listPublicHubs`, `createClientIdentity`, memory, analytics) and `ThalovantClient` over the `wss` and `https` protocols work in web bundles using the global `fetch`, the global `WebSocket`, and Web Crypto (AES-128-GCM via `crypto.subtle`).
- Add a `browser` map plus a `browser` export condition to package.json so bundlers (esbuild, webpack, Vite, Rollup) substitute browser-safe platform modules and never pull `ws`, `mqtt`, `yaml`, or `node:` builtins into web bundles. The Node entry point and runtime behavior are unchanged.
- The `mqtt` transport stays Node-only: constructing `HiveMindMqttTransport` (or calling `mqttTopicsForIdentity`/`mqttConnectionEndpoint`) in a browser throws `ThalovantUnsupportedProtocolError` with a clear message instead of breaking bundling.
- Identity file helpers stay Node-only: `ThalovantIdentity.fromFile()`, `fromConfig()`, and `defaultConfigPath()` throw a descriptive `ThalovantIdentityError` in browsers; construct identities from in-memory objects there.
- Add async crypto helpers `encryptAsJsonAsync`, `decryptFromJsonAsync`, `encryptAsBinaryAsync`, and `decryptBinaryAsync` that work on Node and browsers; transports now use them. The existing synchronous helpers keep working on Node and throw a descriptive error in browsers. Byte-oriented APIs (`runtimeCryptoKey`, `encryptAsBinary`, `decryptBinary`, `encodeHiveBinaryFrame`) are typed as `Uint8Array` but still return `Buffer` instances on Node.
- Add a browser bundling smoke test (`test/browser-smoke.test.ts`, part of `npm test` and CI) that bundles the SDK with esbuild in `platform: "browser"` mode, asserts no Node builtins/`ws`/`mqtt` leak into the bundle, and executes the control-plane and WSS connect paths in a DOM-less sandbox with stubbed `fetch`/`WebSocket` and no real network. Adds `esbuild` as a devDependency.

## 0.2.23

- Add optional `otpCode` and `recoveryCode` options to `controlPlane.login(email, password, options)` for MFA-enabled accounts. They are sent to `POST /v1/auth/token` as `otp_code` and `recovery_code` only when provided; accounts with MFA enabled receive HTTP 401 `mfa_required` without one.

## 0.2.22

- Update the locked transitive dependency `ws` from 8.21.1 to 8.21.2. No SDK code changes.

## 0.2.21

- Update the locked transitive dependency `ip-address` from 10.3.1 to 10.4.0. No SDK code changes.

## 0.2.20

- Update locked dependencies: `mqtt` 5.15.1 to 5.15.2, `ws` 8.21.0 to 8.21.1, `@types/node` 24.13.0 to 24.13.3, `@types/readable-stream` 4.0.23 to 4.0.24, `broker-factory` 3.1.14 to 3.1.15, `ip-address` 10.2.0 to 10.3.1, and `worker-timers` 8.0.31 to 8.0.34. No SDK code changes.
- Add a regression test proving concurrent `ask()` calls on one transport correlate replies by request id.
- Repository automation: schedule dependabot dependency updates limited to minor and patch, dispatch npm publication explicitly, and support npm 12 pack metadata.

## 0.2.19

- Publish the exact npm tarball with a durable CycloneDX SBOM and GitHub provenance and SBOM attestations.

## 0.2.18

- Add the typed `OperationResource` contract and `getOperation()` control-plane method.
