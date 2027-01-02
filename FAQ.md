# FAQ

**Why does `connect()` say "Refusing ws:// to <host>"?**
The access key is part of the WebSocket URL. Over `ws://` it is not encrypted, so anyone between you and the hub can read it. The SDK refuses such a link before anything is sent, unless the host is `localhost`, in 127.0.0.0/8 or `::1`. Give the identity a `wss://` endpoint. If the hub has none and you trust the network, pass `allowCleartext: true` to `ThalovantClient` (or in `client` for `HubSession.forIdentity`). A name that points at your own computer counts as another machine: names are not looked up. The error is a `ThalovantCleartextRefusedError` and carries the `host`. `connect()`, `ask()` and `HubSession.run()` reject with it at once, because trying again cannot change the address. Code: `authorizedUrl` and `isLoopbackHost` (`src/transport-core.ts`). Tests: `test/cleartext-refusal.test.ts`.

**Why does my web page have to pair again after the tab was closed?**
The hub remembers the first Noise key a connection shows it. Since the version after 0.13.18 a page keeps that key in `sessionStorage`, which ends with the tab. A new tab makes a new key, and the hub refuses it with `ThalovantClientKeyRejectedError`. Before, the key stayed in `localStorage`, where any script on the page's origin could read it for as long as it was there. Pair again, or call `setNoiseKeyPersistence("persistent")` before the first connect if the page must stay paired and you trust every script on it. After an update, the first tab that connects takes the old key over and keeps working until it closes. Code: `readNoiseSecret` (`src/platform/browser.ts`). Tests: `test/browser-noise-storage.test.ts`.

**`emit()` resolved. Did the hub act on the message?**
Not necessarily. `emit()`, `reply()`, `sendUtterance()`, `sendAction()`, `sendCode()`, `propagate()`, `escalate()` and `broadcast()` resolving means the message was written to the link and the hub holds the session: it accepted this client's key and password. It does not mean a skill handled the message, or that the hub let this connection publish that type; a hub drops or denies those without closing. A refusal that arrives more than 750 ms after the handshake is not seen either. Over MQTT, and with a `transport` of your own, there is no close to read, so resolving means only "written". One exception: if you call `close()` while the call is still waiting, it resolves at once without the hub's confirmation. Use `ask()` when the answer matters. Code: `ThalovantClient.publish` (`src/client.ts`), `SessionVerdict` and `HiveMindWSSTransport.beginSettling` (`src/transport-core.ts`). Tests: `test/sent-means-accepted.test.ts`.

**Why does `emit()` or `sendUtterance()` reject with "The hub refused this client's Noise key"?**
The hub pins the first Noise key a connection shows it and refuses any other. The key lives in a folder beside the identity file (`noiseStateDir` names another one), so an identity file copied without that folder gets a new key, and the hub closes the link as soon as it sees it. Until 0.13.14 these calls resolved as if the message had gone out. Now they reject with `ThalovantClientKeyRejectedError`, whose `keyFolder` and `otherKeyFolder` say where to look. Copy the key folder along with the identity file, point `noiseStateDir` at the folder that holds the key the hub trusts, or pair again.

**Why is the first `emit()` on a new connection slower than the next ones?**
Only with a key the hub has not seen, on a WebSocket (an XX handshake: first contact, or after the key or the pin was lost). There the hub answers a key it accepts with silence and one it refuses by closing, so the first send resolves once 750 ms have passed since the handshake, or as soon as the hub sends anything. The message is written before the wait. Later connections use KK, whose answer is the hub's verdict, and add nothing; neither does HTTPS polling, where the hub answers every request.

**`healthcheck()` says `connected: true`. Is the link healthy?**
Only if `confirmed` is also `true`, and over MQTT not even then: a broker relays no close, so `confirmed` there says only that the handshake completed. `healthcheck()` is a snapshot and cannot wait: right after an XX handshake `connected` and `handshakeComplete` are true while the hub may still close the link. `await client.checkHealth()` waits for the hub's side (at most the same 750 ms on a silent first-contact link) and rejects with `ThalovantClientKeyRejectedError` or `ThalovantHubRefusedError` when the hub refused; any other drop comes back as a snapshot that is not up. A transport of your own reports `confirmed` as `undefined`: the SDK cannot tell. Code: `ThalovantClient.checkHealth` (`src/client.ts`).

**What happens to a question when the connection drops?**
If the link was up and drops, `ThalovantClient.ask()` (`src/client.ts`, `src/question.ts`) waits up to 6 seconds (less if the caller's timeout is shorter) for it to come back and sends the question then. If the link goes after any part of the question was written, the call fails and the question is not sent again: it may already have run. Ask again only if running it twice is harmless.

**What happens when the computer sleeps or changes network?**
`HubSession.run()` replaces the link after a new network, or after a sleep of more than about 20 seconds (about 80 in a hidden web page, whose timers the browser holds back). In tests on one computer that took 1 to 3 seconds; a real network can take longer. It waits for a question under way to end first. A question already sent is left to its own timeout and is never sent again. A session nobody runs is not watched. Code: `src/moves.ts`, `HubSession.keepLink` and `HubSession.leaveBehind` (`src/session.ts`); tests: `test/moves.test.ts`.

**What if the hub disappears while my computer stays where it is?**
On Node, the WebSocket link asks the hub for a sign of life after 20 seconds of silence, and ends when nothing comes back within 10 (0.13.17 and later). `HubSession.run()` then dials again; without it, the next call finds the link closed. A web page cannot ask: there the next question that goes unanswered tells. Code: `keepAsking` (`src/platform/node.ts`); tests: `test/ping.test.ts`.

**Why is `error.detail` set for an intercom refusal, and where does `error.fields` come from?**
`detail` is the body's `detail` string, else the `detail` string inside an object `detail`, else the body's `message`, else the `message` inside an object `detail` (a `detail` sentence wins). `fields` is the string entries of the body's `fields` list, even one that is empty, else of the list inside an object `detail`, else `[]`. Both follow thalovant-python-sdk 0.14.2 and the shared `api-error-vectors.json`.

**Why does an intercom error's `problem` have no `input` or `ctx`?**
On every route under `/v1/hubs/{id}/intercom`, the SDK removes every `input` and `ctx` member of the error body, at any depth, before the error is made: a validation error repeats the request there, and an announcement's text is in it. Other routes keep the whole body. A sentence the API wrote into `detail` or `message` is not touched.

**Why does `asObject()` show `wss://hub.example.com` and not `wss://hub.example.com/`?**
Since 0.13.8 only `user:password@` is cut from the authority and the rest of the URL is kept as written (IPv6 brackets, a bad port, a query string), as in the Python SDK. The query string is not redacted.

**Why does an urgent `announce` reject with `ThalovantUrgentScopeRequiredError`?**
`priority: "urgent"` (and so every `repeat`) needs the scope `intercom:urgent` in addition to `intercom:send`. Nothing implies it, and nothing was spent (no rate token, no hub call). Sign in again with the scope (a paid plan), or send a normal announcement.

**Why does `updateIntercomSpeaker(..., { receive: true })` reject with `ThalovantNotASpeakerError`?**
A connection that cannot play speech (`can_play` false: `home_assistant`, `developer` and `embedded` unless its owner declared `spec.intercom.can_play: true` on the connection) is listed so it can be greyed out, but it cannot receive and is never part of `all`, a room or a group.

**What does `announcement.replayed` mean?**
The API answered with `Idempotency-Replayed: true`: this is the stored announcement for your key, nothing new was sent, whatever its status. Do not tell the person it was sent anew.

**Why does everything reject with `ThalovantIntercomPlatformDisabledError`?**
Intercom ships dark: until the platform operator turns it on, `getIntercomSettings` reads `unavailable_reason: "platform"` for every hub and every write and announcement is a 503 `intercom_disabled_platform`. Reads and `cancelAnnouncement` still work.

**Is intercom a safety system, and why is there no `intercom()` method?**
It is announce-only text spoken by each speaker's own text-to-speech, and **not a certified safety system**: it does not replace smoke or CO alarms, medical alert devices or emergency services. The mesh already has an `intercom` frame, so the HTTP calls are `announce`, `getAnnouncement`, `listAnnouncements` and `*Intercom*`. The API does not store the text (a keyed hash and the length only), and intercom does not record or store speech; while an alert sounds it only checks whether a reply is an acknowledgement.

**Why did `announce({ wait: true })` reject after the announcement was accepted?**
`wait` polls `getAnnouncement` (`intercom:read`, which `intercom:send` implies); a poll can still fail on a 429 or the network. The announcement exists and the rejection has no id. Create a fresh `idempotencyKey` (`crypto.randomUUID()`) **before** the first call and keep that exact key (a new key is a different attempt and can announce twice), then call again with it and without `wait`: the POST replays the stored announcement, with its id, makes no status read and does not say it twice (with `wait` the repeat call polls again and can reject with the same error). If the first call had no key, nothing can replay it: find the announcement with `listAnnouncements(hubId, { limit: 5 })` (newest first) before sending again.

**Why did my second announcement say nothing, and the result is the first one?**
The same `idempotencyKey` replays the stored announcement (`Idempotency-Replayed: true`) for 24 hours and never sends again, whatever its status. You reused a key (or a constant like `"dinner"`). Use a fresh `crypto.randomUUID()` per announcement you mean to send; to send the same text again on purpose, use a new key.

**`announce` rejected with `ThalovantHubUnreachableError`. Can I send again with the same key?**
Not to send again: a replayed `failed` announcement stays `failed`. The hub may have spoken it, and a `failed` record is not proof that it did not. Read `getAnnouncement(hubId, error.announcementId)`, weigh the risk of saying it twice, and use a new key only when you choose to send a second attempt.

**How do I stop an urgent announcement that is repeating?**
`cancelAnnouncement(hubId, announcementId)` (`intercom:send`; the owner, a manager, a plain member or an administrator, an impersonated session too): status `cancelled`, `hub_confirmed: false` when the hub could not confirm. Only while `sending`, else `ThalovantNotCancellableError` (409). Other controls: the hub's switch, the platform kill switch, a speaker's `receive`, and somebody acknowledging by voice.

**Why is `getAnnouncement(hubId, "..")` refused?**
An id that is `.`, `..`, empty, or holds `/`, `?`, `#`, a backslash or a control character is refused before any request: a dot segment would change the route.

**Why was nobody spoken to?**
A speaker is skipped unless its `receive` is true (`skipped_not_receiving`, even for urgent); a normal announcement is skipped inside quiet hours (`skipped_dnd`; urgent bypasses them); an offline speaker is `offline`. `ThalovantIntercomDisabledError` is the hub's switch being off only when the error is exactly that class: `ThalovantIntercomPlatformDisabledError` and `ThalovantIntercomUnavailableError` (a kid or public hub) are kinds of it, so check them first before telling anybody to change the hub's setting. `delivered` is not "heard": there is no playback receipt.

**How do I connect a Telegram bot to a hub?**
`createBridge({ hubId, connector: "telegram", token: new SecretValue(botToken) })`, add the bot to a group with `bridge.invite_links.add_to_group`, pick chats from `listBridgeChats(bridge.id)` and start it with `updateBridge(bridge.id, { allowed })`. See the README's "Chat apps" section.

**Why does `createBridge()` refuse before sending anything?**
It takes exactly one of `token` and `secrets`, as the Thalovant API does. Telegram, Discord and Mattermost take `token`; Matrix and Twitch take `secrets` (`listChatAppConnectors()` lists each connector's secret keys).

**Can I pass a plain string as a token?**
Yes. It is wrapped in a `SecretValue` at once. Wrapping it yourself keeps it out of your own logs too: a `SecretValue` prints `[redacted]` in `String()`, template strings, `JSON.stringify` and `console.log`.

**How do I pause or resume a bridge?**
`updateBridge(id, { paused: true })` and `updateBridge(id, { paused: false })`. Resuming needs room in the plan's allowance (403 `plan_limit` otherwise).

**What does `bridge.hold` mean?**
`null` when the owner paused it (or it is running). `{ reason: "plan_limit" }` when the plan allows fewer running bridges, and `{ reason: "account_suspended" }` while the account is suspended.

**Which settings did the API refuse?**
`error.fields` on the `ThalovantApiError` lists their names (`bridge_settings_invalid`, `bridge_secrets_invalid`, `bridge_url_*`); never their values.

**Why does `listBridgeChats()` return no rows for Matrix or Twitch?**
Those connectors have no chat discovery: `manual_entry` is `true`, and the ids are typed, checked against the connector's `targets.pattern`.

**Why does Telegram answer 409 `bridge_running` when I list chats?**
A running Telegram bridge owns the bot's update stream. Pause it, list the chats, then resume.

**What happens to a status reason the SDK does not know?**
It is kept as the string the API sent. Every enumeration in `src/chat-apps.ts` is open.

**How should a script or CLI sign somebody in?**
`await api.interactiveLogin()`. On a machine with a browser it opens the Thalovant consent page and waits on `http://127.0.0.1:<port>/callback` (OAuth with PKCE, RFC 8252); elsewhere it prints a device code to approve from any browser. See the README's "Sign in" section.

**Why did `interactiveLogin()` print a device code instead of opening my browser?**
`auto` uses the browser only when `canOpenBrowser()` is true and `GET /v1/auth/native/config` answers with a usable configuration. It is false when `CI`, `SSH_CONNECTION` or `SSH_TTY` is set (`CI=false` counts), and on Linux or a BSD without `DISPLAY` or `WAYLAND_DISPLAY`. An API without browser sign-in answers the configuration 404. Pass `{ method: "browser" }` to force the browser.

**Can a denied or timed-out browser sign-in fall back to a device code?**
No. Once the consent page was shown, its outcome stands: `ThalovantDeviceLoginDeniedError` or `ThalovantDeviceLoginExpiredError` (both with no `statusCode`). Call `interactiveLogin()` again, or `{ method: "device" }`.

**Why is a browser sign-in safer than a device code?**
A device code can be read off one screen and typed in anywhere, and whoever approves it, from any computer, signs the waiting program in, so it can be passed to somebody else (device-code phishing). With browser sign-in, the browser that approves hands its code to this computer's `127.0.0.1`, so a browser sign-in link, or the code it brings back, sent to someone on another computer delivers nothing to the sender. That is all it promises: a forwarded callback port (`ssh -L`, a port-forwarding tool) or another user of this computer can still complete one.

**A browser tab says "This answer does not belong to the sign-in in progress." Did the sign-in fail?**
No. That tab carried another sign-in's `state` (an old tab, another program) and was answered 400; the sign-in in progress keeps waiting for its own answer.

**Can I use `browserLogin()` in a web page?**
No: a page cannot listen on a port. In a browser bundle `browserLogin()` refuses, and `interactiveLogin()` uses the device login. Web apps use their own redirect with `beginNativeSignIn()` and `completeNativeSignIn()`.

**How do I show the sign-in URL in my own UI, or cancel the wait?**
`browserLogin({ prompt: (url) => show(url), openBrowser: false })` shows it without opening anything, and `signal` (an `AbortSignal`) cancels either method and closes the port.

**Why does `browserLogin()` throw a `TypeError` about cleartext?**
The API URL is neither https nor a loopback address. The SDK refuses before asking or opening anything, so a code and its verifier never cross the network in cleartext. `completeNativeSignIn()` refuses the same way.

**How do I sign out after a browser sign-in?**
`await api.revokeApiToken()`. The token is kept exactly as a device login's (`accessToken`, `tokenId`), and revoking it twice sends nothing the second time.

**How do I keep the hostname off the consent page?**
Pass `deviceName: ""`. Only a missing name (`undefined` or `null`) gets the default `thalovant-node-sdk on <hostname>`; an empty one is left out of the URL, and a device login then sends no `client_name`.

**Why does `interactiveLogin()` use a device login although the API offers browser sign-in?**
The configuration was unusable. A `token_endpoint` with a colon anywhere, or a `%` not followed by two hex digits, and an `authorization_endpoint` on port 0 or with a host that is not an IP address or an ASCII hostname (`xn--` for an international name; no `_`, `%` or empty label), all count as unusable. No request ever leaves the API's own origin.

**Why does a callback's `error` sometimes not show in the error?**
Only RFC 6749's seven codes (`invalid_request`, `unauthorized_client`, `access_denied`, `unsupported_response_type`, `invalid_scope`, `server_error`, `temporarily_unavailable`) are kept. Anything else was chosen by whoever opened the tab, and could be the state or a code.

## Does `console.log(result)` or `JSON.stringify(result)` of `createClientIdentity()` print the access key and password?

No (0.13.2 and later). The result prints `[redacted]` for `identity`, `hub` and `client` secrets through `toJSON()`, `toString()` and `util.inspect`; use `result.asObject({ includeSecrets: true })` or `result.identity.accessKey` on purpose to read them. Earlier versions printed them.

## Why does `ask("stop")` reject, when the hub did what was asked?

The hub finished the request and spoke nothing, so there is no reply to return. Since 0.13.4 that is `ThalovantNoReplyError`, a kind of `ThalovantTimeoutError`: check `error instanceof ThalovantNoReplyError` before the timeout. It is raised only when the hub said the turn was over (`ovos.utterance.handled`, or `hive.query.complete` for `query()`) with no speech and no failure event. A hub that never said it finished is never this error: with no speech and no failure event, the deadline is a plain `ThalovantTimeoutError`, while `ask()` still returns speech it got or throws the failure the hub sent (`query()` needs `hive.query.complete` for a reply). A `HubSession` keeps its link on `ThalovantNoReplyError`.

## My question timed out or was aborted while another call was using the session. Was it sent?

No (0.13.15). A question whose `timeoutMs` runs out, or whose `signal` aborts, while it waits its turn, for the session, for the link or behind another message, is never written, and the link stays up for the others. With a `transport` of your own the SDK cannot take back a question it has handed over, so there a timeout does not prove that it was not sent. One that was already being written may have reached the hub: check the result before you ask again.

**Managed hub recovery.** By default, `ask()` waits 12 seconds. If a managed hub confirms it queued this question during recovery, the client allows up to 45 extra seconds once, without resending. A silent hub gets no extra time. Set `timeoutMs` for a fixed deadline; on a `HubSession` it covers the whole call, the wait for the session's other calls and for the link included. With an explicit deadline, set `waitForRecovery: true` only if you also want that extra time.
