# Quick facts: @thalovant/sdk

| Fact | Value |
| :--- | :--- |
| Package | `@thalovant/sdk` (npm) |
| Version | `package.json` and `src/version.ts` `SDK_VERSION` (0.13.13 when this was written; `auto-release.yml` bumps the patch on each merge that changes the package) |
| Licence | MIT |
| Runtime | Node.js 20 or newer; browsers through the package's `browser` map (`platform/node.js`, `loopback.js` and `transport-mqtt.js` swapped for their browser twins) |
| Entry point | `dist/src/index.js` (ESM), types `dist/src/index.d.ts` |
| Source of the entry point | `src/index.ts` |
| Tests | `npm test` (builds with `tsc`, then `node --test dist/test/*.test.js`) |
| Package check | `npm pack --dry-run` |
| Parity contract | `contracts/sdk-parity.json`, checked by the `SDK parity` workflow; newest acknowledged reference digest `8fffb9096b07` (a redirect of a hub request is refused on a session the caller passes in too); older digests stay listed |
| Sleep, new network | `HubSession.run()` replaces its link after a new network or a sleep of more than about 20 s (`src/moves.ts`); measured on one computer: 1 to 3 s. In a browser: the `online` event, and a sleep of more than 80 s while the page is hidden |
| Ping (Node, WebSocket) | after 20 s with nothing heard; no answer within 10 s ends the link (`keepAsking`, `src/platform/node.ts`, 0.13.17). Not in a browser |
| Conformance record | `contracts/conformance-results.json`, written by `npm run record-conformance` |
| Release | merge to `main`; `.github/workflows/auto-release.yml` publishes the version in `package.json` when no tag has it |

## Hub link, key storage, profile (after 0.13.18)

| Fact | Value |
| :--- | :--- |
| `ws://` | refused with `ThalovantCleartextRefusedError` (a `ThalovantConnectionError`, with `host`) unless the host is `localhost`, in 127.0.0.0/8 or `::1`; nothing is resolved; refused before the key is added to the URL |
| Opt-in | `allowCleartext: true` (default `false`) on `new ThalovantClient()`, `fromIdentityFile()`, `fromConfig()`, `fromEnv()`, `new HiveMindWSSTransport()` |
| Not affected | `wss://`; HTTPS polling and MQTT already needed TLS |
| Retries | none: `connect()`, `ask()` and `HubSession.run()` reject with it at once |
| Noise key and derived keys in a web page | `sessionStorage` by default; `setNoiseKeyPersistence("session" \| "memory" \| "persistent")`, read back with `noiseKeyPersistence()` |
| Entries | `thalovant:noise:noise_key`, `thalovant:noise:noise_psks.json` (secret); `thalovant:noise:noise_pins.json` (public, always `localStorage`) |
| Old `localStorage` key | moved out on the first connect, unless `"persistent"` |
| `getProfile()` | `GET /v1/users/profile`, access token; returns the answer's `data` as `AccountProfile` (`id`, `email`, `display_name`, `role`, and whatever else the API sends) |
| Code | `authorizedUrl`, `isLoopbackHost` (`src/transport-core.ts`); `src/platform/browser.ts`; `src/control.ts` |
| Tests | `test/cleartext-refusal.test.ts`, `test/browser-noise-storage.test.ts`, `test/account-profile.test.ts` |

## A send that waits for no answer (0.13.14)

`emit`, `reply`, `sendUtterance`, `sendAction`, `sendCode`, `propagate`, `escalate`, `broadcast` on `ThalovantClient`; the same calls on `ThalovantConversation` and `HubSession` go through them.

| Fact | Value |
| :--- | :--- |
| Resolving means | the frame is written and the hub holds the session |
| Resolving does not mean | the hub acted on it; a later drop, denial or refusal is not seen. A call cut short by the caller's own `close()` resolves without the hub's confirmation, when its frame was written and no refusal had been read (a refusal already read, or a failed write, still rejects) |
| Hub refused this client's key | `ThalovantClientKeyRejectedError` (`keyFolder`, `otherKeyFolder`) |
| Hub refused the credentials otherwise | `ThalovantHubRefusedError` |
| Link closed otherwise before the hub confirmed | `ThalovantConnectionError` |
| Session known to be held | KK handshake; a frame from the hub under the session's keys; link still open 750 ms after the handshake (`REFUSAL_SETTLE_MS`); HTTPS polling (each request answered) |
| Added wait | 750 ms from the handshake on a WebSocket link just opened with XX and still silent; until a close in progress is handed over (10.75 s at the very most, then a connection error) when the hub refuses with no status; 0 otherwise |
| Written twice | never |
| Cannot tell | MQTT, a custom `transport` |
| `healthcheck()` | snapshot, no wait; `confirmed` is `true` only once the hub holds the session, `undefined` for a custom transport. Over MQTT `confirmed: true` says only that the handshake completed: a broker relays no close |
| `checkHealth(timeoutMs?, signal?)` | connects, waits for the hub's side; rejects with the refusal; any other drop is a snapshot that is not up; verdict not had: `confirmed: false` and `lastError` |
| `intents()` and the other inventory calls | send through `emit()`: on a refused link they reject with the refusal when the close is read, not with `ThalovantTimeoutError` at the deadline; timing on a kept link unchanged |
| Not changed | `connect()`, `connectWithInfo()`, `ask()`, `query()`, `waitForEvent()`, `HubSession.run()` |
| Code | `ThalovantClient.publish`, `.checkHealth` (`src/client.ts`); `SessionVerdict`, `HiveMindHttpTransport.sessionVerdict`, `HiveMindWSSTransport.beginSettling` and `.windowClosing` (`src/transport-core.ts`) |
| Tests | `test/sent-means-accepted.test.ts` |
| Reference | thalovant-python-sdk #134, `docs/sent-means-accepted-porting.md` |

## An ask that ends with nothing said (0.13.4)

| The hub, before the deadline | `ask()` / `query()` rejects with | `HubSession` link |
| :--- | :--- | :--- |
| finished (`ovos.utterance.handled` / `hive.query.complete`), no speech, no failure event | `ThalovantNoReplyError` (extends `ThalovantTimeoutError`) | kept |
| `ask()`: never said it finished, no speech, no failure event | `ThalovantTimeoutError` | dropped |
| `query()`: no `hive.query.complete` and no hard failure event (speech or an unmatched intent included) | `ThalovantTimeoutError` | dropped (`HubSession` has no `query()`) |

Without the end marker, `ask()` still returns the speech it got, or throws the failure the hub sent.

Source: `src/client.ts`, `src/errors.ts`, `src/session.ts`. Shared cases: `test/no-reply-vectors.json`, run by `test/no-reply-vectors.test.ts`.

## Sign-in surface (0.11.0)

| Method on `ThalovantControlPlane` | Routes | Resolves with | Rejects with |
| :--- | :--- | :--- | :--- |
| `browserLogin({ scopes?, deviceName?, openBrowser?, timeoutMs?, prompt?, signal?, openUrl? })` | `GET /v1/auth/native/config`, then `POST {token_endpoint}` (`/v1/auth/native/token`) | the token answer (`JsonRecord`) | `ThalovantDeviceLoginDeniedError`, `ThalovantDeviceLoginExpiredError`, `ThalovantApiError`, `TypeError` (cleartext API), `AbortError` |
| `interactiveLogin({ method?, scopes?, deviceName?, openBrowser?, timeoutMs?, signal?, openUrl? })` | browser sign-in, or device login (`POST /v1/auth/device/authorize`, `/v1/auth/device/token`) | the token answer | the chosen method's errors |
| `loginWithBrowser(...)` (device login, unchanged) | `POST /v1/auth/device/authorize`, `/v1/auth/device/token` | the token answer | unchanged |

| Fact | Value |
| :--- | :--- |
| Capability | `browser-login` (required), vectors `test/browser-login-vectors.json` (119 cases, sha256 `b0c73f808c4f...`) |
| Method names | `LoginMethod = "auto" \| "browser" \| "device"`; default `auto` |
| Redirect | `http://127.0.0.1:<port>/callback`, port bound as 0 on `127.0.0.1` only (`loopbackRedirectUri`) |
| Client id | `SDK_CLIENT_ID = "thalovant-sdk"` (the configuration's `sdk_client_id` wins) |
| Timeouts | browser 300000 ms (`DEFAULT_BROWSER_LOGIN_TIMEOUT_MS`), device login 900000 ms |
| Device name | `thalovant-node-sdk on <hostname>` when none is given, at most 120 code points (`MAX_DEVICE_NAME_LENGTH`); `""` sends none |
| Callback errors kept | RFC 6749's seven codes (`OAUTH_ERRORS` in `src/loopback.ts`); anything else is null |
| Listener limits | head 16 KiB (`MAX_REQUEST_HEAD`), head read 10 s, drain 2 s / 1 MiB after every answer; the accepted tab waits for the end |
| Request bound | configuration and exchange 10 s each; no request leaves the API's origin |
| Browser rule | `canOpenBrowser(env?, platform?)`: never with `CI`, `SSH_CONNECTION`, `SSH_TTY`; macOS and Windows yes; elsewhere `DISPLAY` or `WAYLAND_DISPLAY` |
| Pure pieces | `src/native-auth.ts`: `browserAuthorizationUrl`, `loopbackRedirectUri`, `newState`, `newVerifier`, `challengeFor`, `NativeSignInConfig.fromResponse`, `canOpenBrowser`, `defaultDeviceName` |
| Listener | `src/loopback.ts` (`LoopbackListener`, `classifyRequest`, `responseBytes`; `node:net`, internal); `src/loopback.browser.ts` refuses in a browser bundle |
| Tests | `test/browser-login-vectors.test.ts` (the vectors), `test/browser-login.test.ts` (edges), `test/browser-smoke.test.ts` (the browser bundle) |

## Chat apps surface (0.10.0)

| Method on `ThalovantControlPlane` | Route | Returns |
| :--- | :--- | :--- |
| `listChatAppConnectors()` | `GET /v1/bridges/connectors` | `ChatAppConnector[]` |
| `getBridgeNetworks({ hubId? })` | `GET /v1/bridges/networks` | `BridgeNetworks` |
| `listBridges({ hubId?, ownerId?, limit? })` | `GET /v1/bridges` | `Bridge[]` |
| `createBridge({ hubId, connector, token? \| secrets?, settings? })` | `POST /v1/bridges` | `Bridge` |
| `getBridge(bridgeId)` | `GET /v1/bridges/{id}` | `Bridge` |
| `updateBridge(bridgeId, changes, { etag? })` | `PATCH /v1/bridges/{id}` | `Bridge` |
| `replaceBridgeToken(bridgeId, token)` | `PUT /v1/bridges/{id}/token` | `Bridge` |
| `replaceBridgeSecrets(bridgeId, secrets)` | `PUT /v1/bridges/{id}/secrets` | `Bridge` |
| `listBridgeChats(bridgeId)` | `GET /v1/bridges/{id}/chats` | `BridgeChatList` |
| `sendBridgeTestMessage(bridgeId, chatId)` | `POST /v1/bridges/{id}/test` | `BridgeTestResult` |
| `getBridgeAvatar(bridgeId)` | `GET /v1/bridges/{id}/avatar` | `BridgeAvatar` (`content: Uint8Array`, `content_type`) |
| `deleteBridge(bridgeId)` | `DELETE /v1/bridges/{id}` | `void` |

- Models and open enumerations: `src/chat-apps.ts` (`Bridge`, `BridgeStatus`, `BridgeHold`, `ChatAppConnector`, `BridgeStatusReason` ...).
- Create result display: `JSON.stringify(result)`, `console.log(result)`, `String(result)` print the redacted `asObject()` view (`withRedactedDisplay`, `src/control.ts`); `beginNativeSignIn()` hides `verifier`/`state` from inspect and `String()`.
- Secrets: `SecretValue` (`src/chat-apps.ts`), printed as `[redacted]`, read with `reveal()`.
- Errors: `ThalovantApiError.fields` (`src/errors.ts`), the setting or secret names a refusal is about.

## Intercom (0.12.0; scopes `intercom:read`, `intercom:send`, `intercom:urgent`, `hubs:write`)

`announce({ wait: true })` polls `getAnnouncement` (`intercom:read`, which `intercom:send` implies); `priority: "urgent"` (every `repeat`) needs `intercom:urgent` as well as `intercom:send`. Announce-only text spoken aloud on a hub's speakers. Not a certified safety system; the API does not store the text (keyed hash and length only). Named `announce` / `*Intercom*`: the mesh already has an `intercom` frame.

| Call | Endpoint | Returns |
|---|---|---|
| `getIntercomSettings(hubId)` | `GET /v1/hubs/{id}/intercom/settings` | `IntercomSettings` |
| `setIntercomSettings(hubId, enabled)` | `PUT /v1/hubs/{id}/intercom/settings` | `IntercomSettings` |
| `listIntercomSpeakers(hubId)` | `GET /v1/hubs/{id}/intercom/speakers` | `IntercomSpeakerList` (speakers have `kind`, `can_play`; the list `policy_synced`, `unavailable_reason`) |
| `updateIntercomSpeaker(hubId, clientId, { receive?, room?, groups?, dnd? })` | `PATCH /v1/hubs/{id}/intercom/speakers/{client_id}` | `IntercomSpeaker` |
| `announce(hubId, { text, targets, priority?, repeat?, lang?, idempotencyKey?, wait?, waitTimeoutMs?, pollIntervalMs? })` | `POST /v1/hubs/{id}/intercom/announce` | `Announcement` (`replayed`; deliveries have `detail`) |
| `getAnnouncement(hubId, id)` | `GET /v1/hubs/{id}/intercom/announcements/{id}` | `Announcement` |
| `cancelAnnouncement(hubId, id)` | `POST /v1/hubs/{id}/intercom/announcements/{id}/cancel` (`intercom:send`; 409 `not_cancellable`) | `Announcement` (`status: "cancelled"`, optional `hub_confirmed`) |
| `listAnnouncements(hubId, { limit?, cursor? })` | `GET /v1/hubs/{id}/intercom/announcements` | `AnnouncementList` |

- Models: `src/intercom.ts`. Errors (`src/errors.ts`): `ThalovantIntercomDisabledError`, `ThalovantHubUnreachableError` (502; the text may or may not have been spoken; `announcementId` names the `failed` record: read it before sending again, and use a new key), `ThalovantNotCancellableError` (409), `ThalovantRateLimitedError`; the plan error is HTTP 402 or 403 `plan_limit` (`ThalovantPlanError`). Final-API errors (constants in `IntercomProblemCode`): `ThalovantUrgentScopeRequiredError`, `ThalovantUrgentBusyError` (`scope`), `ThalovantSkillNotInstalledError`, `ThalovantNotASpeakerError` (`kind`, `notSpeakers`), `ThalovantReservedNameError`, `ThalovantHubLockedError`, `ThalovantImpersonationNotAllowedError`, `ThalovantTooManyTargetsError` (`matched`), `ThalovantIntercomUnavailableError` (`reason`), `ThalovantIntercomPlatformDisabledError`, `ThalovantIntercomNotConfiguredError`, `ThalovantManagedClientError`; `ThalovantNotCancellableError.announcementStatus`. Text rule: NFC, 1-280 code points, no `<` `>`, control, bidi/format characters or lone surrogates; DND on needs a valid IANA timezone and `start !== end`; at most 50 names per target list.
- Idempotency: one fresh `crypto.randomUUID()` key per announcement; the same key replays the stored result (`Idempotency-Replayed: true`) and never re-sends (a replayed `failed` stays `failed`). Ids (hub, client, announcement) that are `.`, `..`, empty or hold `/ ? #`, a backslash or a control character are refused before any request (`intercomId`, `src/intercom.ts`). No request timeout is set by the SDK.
- Tests: `test/intercom.test.ts`.

**Managed hub recovery.** By default, `ask()` waits 12 seconds. If a managed hub confirms it queued this question during recovery, the client allows up to 45 extra seconds once, without resending. A silent hub gets no extra time. Set `timeoutMs` for a fixed deadline; on a `HubSession` it covers the whole call, the wait for the session's other calls and for the link included. With an explicit deadline, set `waitForRecovery: true` only if you also want that extra time.
