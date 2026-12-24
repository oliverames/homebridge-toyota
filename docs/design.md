# Design

This plugin exposes a Toyota North America vehicle to HomeKit using only services HomeKit already defines. The Toyota side is a TypeScript port of the client logic in RedLink, the author's iOS Toyota app (its `ToyotaKit` module).

## HomeKit mapping

The rule is native-only: no lights, switches or outlets standing in for something else, and nothing that duplicates a device HomeKit already has.

| Vehicle fact | HomeKit service | Source | Notes |
| --- | --- | --- | --- |
| Door lock state, lock and unlock | `LockMechanism` ("Doors") | Remote status, `door-lock` and `door-unlock` commands | Current state is `SECURED` only when every door that reports a lock token is locked, `UNSECURED` if any is unlocked, and `UNKNOWN` otherwise. A closed door is never read as a locked door (RedLink fixed that bug). |
| Each door, trunk or hatch, hood, window and moonroof position | One `ContactSensor` per reported opening | Remote status | Closed is `CONTACT_DETECTED`. An opening that reports no position gets no sensor. On by default, `exposeOpenings: false` removes them. |
| EV high-voltage battery level, low state, charging | `Battery` ("EV Battery") | EV status | Created only when Toyota returns a valid state of charge. `StatusLowBattery` at 20% or below. `ChargingState` is `CHARGING` or `NOT_CHARGING`. |
| Charging cable | `ContactSensor` ("Charging Cable") | EV status `plugStatus` | Closed is plugged in. The codes are undocumented: 12 (unplugged) and 40 (charging) are confirmed on a 21MM bZ; 36, 45, 56 and 60 (plugged in) follow the ha-toyota-na project. Any other code leaves the sensor unchanged and is logged once. |
| Identify | HomeKit's Identify routine | `hazard-on`, then `hazard-off` after 10 seconds | Only with the hazard capability, at most once a minute. Turning off is tried three times, because Toyota reports no hazard state to check. |
| Remote start (optional) | `Fan` ("Climate") on an electric car, `Switch` ("Remote Start") on others | `engine-start`/`engine-stop` (including 21MM EVs), or `startClimate`/`stopClimate` on 24MM EVs | Off by default and the only non-native service. State follows engine or climate status. See below. |

### The one exception: Remote Start

HomeKit has no remote-start, ignition or preconditioning type. On an electric car, where a remote start only runs the climate, it is a `Fan` named "Climate"; on others a `Switch` named "Remote Start" is the least misleading stand-in. It is opt-in (`remoteStart.enabled`, default `false`), and the schema says what it does. On a 24MM EV the switch starts and stops climate (RedLink's `climateOn`/`climateOff`, 68 F auto) because that is the remote-start equivalent. On other vehicles, 21MM EVs included, it sends `engine-start` and `engine-stop`. The switch reflects reported state, not the request, and returns to the reported state if the vehicle does not confirm.

#### Preparing the vehicle first

Remote start with the car unlocked or a window down is easy to do by accident, so by default (`remoteStart.prepare`, on) the controller prepares the vehicle before it sends the start. It reads status and then walks four checks in order: (1) refuse if a door, the hood or the hatch is open; (2) `door-lock` when a door reports unlocked; (3) `power-window-close` for an open window and `sunroof-close` for an open moonroof; (4) `trunk-lock` when the hatch reports an unlocked token. Every step is decided from the latest status, so a satisfied step is skipped and a second run sends nothing new. The open-opening check runs again before each step.

Each command is confirmed the way a lock is (up to six status reads at 10 second intervals, `sendAndConfirm` in `controller.ts`). A refused command, a rate limited read, a read that is still failing at the end of the window, or a command Toyota accepts that the report never shows, abandons the start with the reason, and the switch returns to off. A single 500 or 503 does not: the first status read gets one retry after 5 seconds, and a failed confirmation read is followed by the next one. Commands themselves are never resent.

Capability gating copies RedLink (`ToyotaCommandAvailability` and `supportStatus`): the commands are not offered on 17CY, a step needs an enabled capability name whose words match (`powerWindowCapable`, `moonRoofCapable`, `trunkLockUnlockCapable`, never a negated name), and every bZ is treated as having no remote moonroof command. A vehicle that does not report the capability keeps its window open or hatch unlocked, the log says so, and the start still goes ahead. The hatch lock is read from a lock token in the hatch's status section (`parse.ts` reads it for the trunk kind while `doorsLocked` counts doors only), so a vehicle that never reports one gets no `trunk-lock`. Preparation relies on Toyota's cached report.

### Auto-lock (opt-in)

Ported from RedLink's `ToyotaAutoLock` (`src/autolock.ts`). Toyota exposes no key or fob proximity, gear or ignition signal, so "parked and not in use" is inferred. The main signal is the car reporting off (`engine-status`, read every poll): the owner noted that people rarely sit in a car that is off. Every door, the hatch and the hood must be closed and climate off, and the lock report must be at most 5 minutes old; an unknown engine state fails closed. Fresh telemetry speed above zero (`v3/telemetry`, `v2/telemetry` on 17CY) or a position that moved since the unlock vetoes the lock. The vehicle's own interlock refuses a remote lock while a key is inside.

Limits, as in RedLink: 15 minutes of grace after an unlock from HomeKit, 10 minutes between attempts, 3 attempts per unlocked episode, and the count resets when the car is next seen locked or 6 hours after the last attempt. Two additions for an unattended plugin: the doors must have been reported unlocked for `autoLock.afterMinutes` (default 10, counted from the report time), and fresh-report requests made for auto-lock are capped at 3 per episode, at least 15 minutes apart, so a car left unlocked overnight is not woken every 15 minutes. State is saved per vehicle (`autolock-<VIN>.json`). Telemetry is read only while the doors are reported unlocked. The lock itself goes through the normal command path and is confirmed from status. If RedLink's own auto-lock is also on, both may try; locking is idempotent, but each counts against Toyota's limits.

Home app automations ("when I leave, lock Doors") remain the native way to lock on departure.

Toyota sometimes sends a lock report with no door, hatch or hood positions (seen on a 21MM bZ, whose full reports do carry them). A listed door, hatch or hood with no position is not evidence that it is closed, so auto-lock asks for a fresh report within its usual limits, and warns and stays off if the positions never come. When only time is missing (the unlock delay or the HomeKit-unlock grace), an update is scheduled for the moment it ends instead of waiting for the next one.

The lock also has HomeKit's Lock Management service with its auto-lock timeout, in seconds, linked to the lock. 0 turns auto-lock off; any other value is rounded to whole minutes between 1 minute and 24 hours. A HomeKit change is written to this platform's `autoLock` in `config.json` (found by platform and name; left alone if that is ambiguous), keeping the file's 4-space format and permissions. Child bridges get their settings from the main Homebridge process, which reads `config.json` only at its start, so the value is also kept in `autolock-setting-<vin>.json` with the setting it replaced. That copy applies until Homebridge restarts and reads the new setting, then is cleared; if the Homebridge setting is edited first, the edit wins. A change starts the unlocked count again and keeps the grace after a HomeKit unlock. The service's control point is required by HomeKit and ignored. The Home app does not show this service for a bridged HomeKit lock (checked December 2026); other HomeKit apps may.

### Matter

The Home app shows an auto-lock delay, **Automatically Lock After**, for the Matter lock and not for the bridged HomeKit one (checked on an iPhone, December 2026). HomeKit's own framework lists only a plain Lock Mechanism for the Matter lock, so the delay cannot be read or set there. To offer it, on Homebridge 2 with Matter on for the child bridge the doors are also published as a Matter DoorLock (`src/matterlock.ts`). Its `lockState` follows the same report as the HomeKit lock (combined with the hatch when `combineLocks` is on; unknown when the report is over 12 hours old), and lock and unlock go through the same command path. Homebridge marks the lock as locked or unlocked as soon as the plugin's handler returns, so the handler fails the command when the car or Toyota does, answers after 8 seconds when confirming takes longer, and then puts back the state the car last reported. The 3-second check below also corrects a lock state that drifted from it.

`autoRelockTime` (seconds) is this plugin's auto-lock delay, kept in step both ways with the Lock Management timeout and `config.json` through the same path. Matter gives the plugin no callback for an attribute a controller writes, so the plugin reads it back every 3 seconds; a change is rounded to whole minutes and written back. Under the Matter spec the lock does its own relocking, which fits: the plugin's auto-lock, with its open-door, engine and movement checks, is the relocking. A controller that relocked on its own timer would not get those checks, which is why some lock makers advise turning Home's auto-lock off in favor of their app; here the two are the same setting.

The rest of the car is part of the same Matter device (`src/matterparts.ts`): the EV battery is a power source on the lock, and the openings, cable and At Home are child endpoints. Climate or Remote Start is a separate Matter device by default, because as a child endpoint it made Home label the car's tile All Off instead of Locked; `matter.climate` chooses. Home on macOS showed them as one accessory with one tile (December 2026), and a lock paired before the parts existed kept its pairing. Two limits: Homebridge sends each part's name as a label, but Home gives every part the device's name; and the parts are fixed when the device is registered. So publishing waits up to a minute for the first report, sensors saved from the last run are kept, and one first reported later joins at the next restart. A Matter fan has no commands, only written attributes, and one tap can write both mode and speed, so a write that matches what is already shown or asked for sends nothing. Matter has no counterpart for Jammed or a status fault, so the lock state goes unknown when sign-in fails or the report is too old.

With `homekitAccessory` off, the HomeKit accessory is removed only after the Matter device is published, and stays when Matter is off for the bridge. `wakeOnHomeAppOpen` depends on HomeKit reading the lock when Home opens; Matter controllers hold a subscription instead, so the plugin gets no such signal.

Homebridge restores the attribute values it saved, which can be old. The plugin sends its own auto-lock delay before it starts reading for changes; without that, a delay from an earlier run was taken for a change made in Home.

The plugin still builds against Homebridge 1 and types the small part of the Matter API it uses. Cached Matter accessories for vehicles no longer on the account are removed.

### Names, metadata and availability

Every service carries the vehicle's name (Toyota nickname, else the accessory name) in both `Name` and `ConfiguredName`. iOS reads `ConfiguredName` for added services, and Siri matches it. `ConfiguredName` is written only while empty, so a Home app rename survives restarts. The Doors lock is the primary service. `FirmwareRevision` is the plugin version from `package.json`.

HomeKit shows No Response (`SERVICE_COMMUNICATION_FAILURE`) in two cases only: while sign-in needs attention (a `fatal` poll outcome), and on a cached accessory before the first vehicle list, where writes would otherwise be accepted with no handler behind them. Ordinary outages keep last-known values, and the 12-hour freshness rule marks locks Unknown and contact sensors with `StatusFault`.

### Location, At Home and Jammed

Remote status carries `latitude`, `longitude` and `locationAcquisitionDatetime`; `v1/location` and `v3/telemetry` answer 403 for the 21MM bZ, so the position comes from the status read the plugin already makes. With `home` configured, an `OccupancySensor` ("At Home") is detected while the last position is within `radiusMeters` (default 150) of home, which makes arrival and departure usable in Home automations. Departure shows only when the car next reports a position, typically when it is parked elsewhere. Coordinates never appear in logs.

Auto-lock's parked evidence is the car reporting off; the position only vetoes, when a fresh one is more than 50 m from where the doors were first seen unlocked, and that starts the episode over. Toyota's own `VEHICLE_MOVING` refusal remains the last guard.

A lock attempt that fails sets `LockCurrentState` to `JAMMED`, which the Home app surfaces as an alert, and keeps it until a locked report, a new lock or unlock request, or one hour. A refusal because another command is running does not.

Room assignment and grouping are HomeKit-side: put the accessory in a room with the vehicle's name and the Home app drops the shared prefix from tile names.

### Logging

Info, warning and error lines are also appended to `history.log` in the plugin's storage folder (mode 0600, one older file kept, 1 MB each), since Homebridge truncates its own log.

Info level, always on: the startup settings summary (no credentials), the first report's openings, every lock state change with the car's report time, each opening opened or closed, charging started or stopped, the engine or climate turning on or off, every HomeKit request ("HomeKit asked to lock the doors"), each command's acceptance and confirmation time, fresh-report requests and their result, auto-lock attempts, full sign-ins, a sign-in picked up from the settings page, and outage start and recovery.

Debug level: every Toyota request with method, path, status and duration (network failures by kind, such as `timed out` or `TypeError (ENOTFOUND)`), each token refresh with the remaining access and sign-in lifetime, a one-line summary after every update (doors, open items, report age, battery, engine), command requests, auto-lock's reason for not locking, backoff and fast-polling decisions, and HomeKit requests answered No Response. The `debug` setting sends these to the normal log marked `[debug]`, so they show without restarting Homebridge with `-D`.

No line carries a password, client key, token, guid, device id, email or full VIN. Paths carry no VIN (it travels in a header), refusal reasons pass through `redact()`, and `test/logging.test.ts` checks a refresh, reads, a command and a refused request for every one of those values.

## Rejected options

- **Fuel level as `Battery`.** A gas tank is not a battery, and `Battery` carries low-battery and charging semantics that would be false. Fuel level is never exposed. A hybrid's traction battery is not exposed either unless Toyota reports a charge level.
- **`HeaterCooler` or `Thermostat` for climate, or a `TemperatureSensor`.** Both climate services require a current temperature, and a sensor is nothing but one. Toyota reports a target temperature and running state only: RedLink's data inventory (`docs/trends-data-inventory-2026-09-06.md`) found no endpoint returning cabin, outside, tire or HV battery temperature for the bZ. Any of these would show invented data.
- **Switches for hazards, horn, headlights, charging start/stop, sunroof and windows.** Momentary actions and commands with no state HomeKit models. They would be fake accessories. RedLink and Shortcuts cover them.
- **A hatch lock with no readable state.** A Hatch `LockMechanism` appears only when the vehicle has the remote hatch command (`trunkLockUnlockCapable`, gated like the preparation steps) and a report actually carries a hatch lock value; it sends `trunk-lock` and `trunk-unlock` and is confirmed from status like the doors. Without a reported value the hatch stays position only, as RedLink treats it.
- **Two locks for one car, by default.** With `combineLocks` on (the default) and the remote hatch command available, the Doors lock also covers the hatch: it reads unlocked when either is, sends the door command, then sends the hatch command only if the report still shows the hatch in the other state. Auto-lock uses the same combined state. `combineLocks: false` restores the separate Hatch lock.
- **`GarageDoorOpener` for the trunk.** Wrong semantics and a Siri safety prompt for the wrong thing.
- **`OccupancySensor` for "driving" or "occupied".** Toyota does not report occupancy or ignition. The one occupancy sensor is At Home, from the reported position, which is real data.
- **Odometer, tire pressure, trips, health, service history.** No HomeKit type exists, and polling the extra endpoints costs rate limit for nothing.
- **A `SecuritySystem` or `Doorbell` for alerts.** Not a fit.
- **Exposing vehicle-wake (`refresh-status`) as a button, or waking on a fixed timer.** The plugin wakes the car only when its last report is stale, at most once per interval. See "Polling".

## Authentication

Ported from `ToyotaAuthService`:

1. `POST` the ForgeRock `authenticate` endpoint, answering callbacks: `NameCallback` "User Name", `PasswordCallback` password, `ui_locales`, choice and confirmation callbacks with index 0.
2. A `PasswordCallback` titled "One Time Password" means Toyota sent a code. See below.
3. Trade the `tokenId` for an authorization code at `authorize` (cookie `iPlanetDirectoryPro`, redirects not followed, code read from the `Location` header).
4. Exchange the code at `access_token` (client `oneappsdkclient`, PKCE method `plain`).
5. Validate the `id_token` (algorithm not `none`, audience `oneappsdkclient`, not expired) and use `sub` as the GUID. The signature is not verified, matching RedLink; only the TLS response from Toyota is trusted.

Refresh tokens are single use. The client therefore refreshes inside one in-flight promise, persists the rotated session before using it, refreshes proactively when 5 minutes remain, and on a 401 or 403 refreshes once and retries once. A refresh that gets no answer (5xx, timeout or network failure) is tried once more after 3 seconds, because Toyota may have spent the token before the response was lost (seen as a 504 followed by `invalid_grant` 11 minutes later, 2026-12-22); whether Toyota accepts it again that soon is not known yet, and `history.log` records it. If the saved refresh token is rejected (`invalid_grant`), a backup login takes over, and only when none works does it fall back to a full sign-in.

Backup logins exist because a lost refresh cannot be prevented from the client: with 30-minute access tokens there are about 55 refreshes a day, and both a gateway 504 (2026-12-22) and a server restart around a refresh (2026-12-24) ended a sign-in that was valid for 90 days. After a sign-in the plugin trades the same login for up to `BACKUP_LOGIN_COUNT` more authorization codes, each its own grant with its own refresh token, and saves them in `backup-logins.json`. A backup is removed only after the session it produced is on disk, or when Toyota rejects it; an outage keeps it. An idle one is renewed when it has less than 45 days left. Checked live on 2026-12-24: Toyota granted five, and after a restart with a deliberately spent token on disk one took over without a code. Session files are synced to disk (`flush`, then the directory) before the new token is used.

Toyota also answers 403 while its gateway is unhealthy (alongside 500s and 503s), and every forced refresh is a request to the sign-in server, which answers 429 when it gets too many. So a 401 or 403 forces a refresh at most once every 5 minutes; inside that window the error is returned as is and the poller backs off. A 403 that survives a fresh refresh is reported as a probable client key rotation only after three such requests in a row, because a refreshed token proves the login is fine but one refusal does not prove the key is wrong. The settings page makes a single check, so it reports the key on the first such refusal.

### One-time passcode

Toyota may email a code on sign-in. A config change needs a restart, and a restart starts a new login that invalidates the code, so the primary flow lives in the Homebridge custom settings UI (`homebridge-ui/`, built on `@homebridge/plugin-ui-utils`).

The UI server (`homebridge-ui/server.js`, logic in `src/ui.ts`) reads the saved `username`, `password` and `apiKey` from `config.json`, so secrets never travel to the browser. **Sign in / Send code** runs `ToyotaAuth.signIn` with an in-memory challenge store. When Toyota asks for a code, the redacted challenge stays in the UI server's memory and the page shows "code sent". **Verify** calls `signIn` again with the code, which answers the held challenge rather than starting a new login. On success the UI server writes the session through `FileStore` (the same `session.json`, mode 0600, atomic) and does one vehicle-list call to confirm the key and count vehicles. Responses are a fixed whitelist of fields (configured, signed in, account email, vehicle count, session file mtime, code pending and its assumed expiry, a message); no token, password, key or code is ever returned or logged. Unknown errors are replaced by a generic message.

Handoff to the platform is the session file only:

- `ToyotaClient` remembers the session file's mtime when it reads or writes it. Each `ensureSession` compares it, and a file written by someone else (the UI server) is reloaded. Refreshes by the client itself update the remembered mtime, so they are not mistaken for outside changes.
- Wrong credentials and a pending or rejected code are `fatal` poll outcomes that stop the poller. The platform then checks `sessionFileChanged()` every 30 seconds (one `stat`) and restarts the poller with `start(0)` when a new session appears.
- After a discovery the platform writes `status.json` (vehicle count and time, no secrets) next to the session so the status line can show a count without a Toyota call.

The 10 minute limit on a held challenge (`CHALLENGE_TTL_MS`) is a conservative guess, not a measured ForgeRock timeout. The UI server keeps the challenge only in memory, so it dies with the settings page's server process; the user simply clicks Sign in / Send code again.

Fallback: the `oneTimePasscode` config field and the on-disk challenge (`pending-otp.json`, owner-only, passwords blanked) still work as before: start the plugin, receive the code, put it in the field, restart. After the session is saved Toyota should not ask again until the saved refresh token dies.

Wrong credentials, a pending code or a rejected code pause polling until a sign-in from the settings page or a restart. Retrying would send more codes or risk locking the account.

### Client key

Toyota's OneApp public client key (`X-API-KEY`) rotates every few months. It is required config (`apiKey`), is never bundled or committed, and can be changed without a release. Get the current value by decompiling the Toyota OneApp Android APK (for example with jadx) and reading `NetworkDataProviderIml.apiKey()`. Header names drift with it; they live in `buildHeaders` in `src/client.ts`. The 24MM AppSync key (`graphqlApiKey`) is separate and only used for 24MM remote commands.

## Polling and rate limits

- Default and minimum interval is 5 minutes, configurable upward. One cycle reads cached status (one `GET`), plus EV status for the battery and engine or climate status when Remote Start is enabled. Reads return what Toyota last stored and do not contact the vehicle.
- Stale reports. Toyota serves the car's last upload, which can be hours old. The plugin follows RedLink's stale-report rule (`ToyotaAutomaticWakePolicy.wakesForStaleReport`): after a successful poll, when the report's `occurrenceDate` (or `lastTimestamp`) is `staleReportHours` old (opt-in: default `0` off, minimum 3 when set; waking is off by default to protect the 12 V battery and Toyota's rate limits) and no wake went out within that time, it sends `refresh-status` (`v1/global/remote/refresh-status` with `guid`, `deviceId` and `vin`; the legacy route on 17CY; not on 24MM, whose GraphQL mutation is unverified) and reads status for about two minutes until a newer report appears. The wake time is saved per vehicle (`wake-<VIN>.json`) before the request goes out, so a restart, failure or crash still waits a full interval; a parked car gets at most about eight wakes a day. A report with no time counts as stale, as in RedLink. The envelope's own `timestamp` is Toyota's processing time and is never read. A wake RedLink or OneApp sent shows up as a fresh report, so the plugin adds none of its own on top. The pre-wake mutation is not called.
- EV snapshot. The charge level comes from `v3/electric/status`, a snapshot separate from the door report with its own time (`vehicleInfo.acquisitionDatetime`); `refresh-status` does not update it. While the snapshot says charging, the plugin sends RedLink's `electricRefresh` (`POST v2/electric/realtime-status` with `device-id`, falling back to `v1/global/remote/electric/realtime-status` on 400/404) once the snapshot is `chargingRefreshMinutes` old and no EV refresh went out within that time (saved per vehicle in `ev-wake-<VIN>.json`), then reads EV status for about two minutes. A charging car is on mains power, so the wake costs the 12 V battery little. When `chargingRefreshMinutes` is non-zero, every door wake also sends the EV refresh, best effort, as RedLink does; a refusal there never fails the door wake, and a snapshot under 5 minutes old is not refreshed again. A refused EV refresh, including a 429, never backs off polling or holds up auto-lock: on 2026-12-21 Toyota rate limited this endpoint while status reads kept succeeding.
- Door check on charging. With `doorCheckOnCharge` on (opt-in), a change from not charging to charging sends one `refresh-status`, at least 5 minutes after any other wake, unless the door report is already newer than the EV snapshot. Charging already under way when the plugin starts does not count.
- Command confirmation. When a lock, unlock, window or hatch command is not reported within a minute, the plugin sends one `refresh-status` and reads for about two more minutes before HomeKit shows a failure. The car often acts on a command without uploading a new report.
- Home app wakes. HomeKit reading the Doors lock means the Home app is showing the car, so the controller treats it like RedLink's app-open wake: it sends `refresh-status` in the background when the report is 15 minutes old or more and no wake went out in 15 minutes. HAP does not say who is reading, and a home hub could read on its own, so these wakes are capped at eight in any 24 hours (saved per vehicle in `interest-wake-<VIN>.json`). Opt-in and off by default: `wakeOnHomeAppOpen: true` turns them on. Both wake kinds share one saved wake time, and two never run at once.
- Fast follow-up. After a command, a wake, or a poll that finds the engine running, the poller reads every minute for 10 minutes, so a lock the car makes on its own or the end of a 10 minute remote start shows within a minute. A shorter wait never overrides failure backoff or the 429 floor.
- Freshness display. A report older than 12 hours (`STALE_DISPLAY_MS`) shows the locks as Unknown rather than a confident state; when wake requests are opted in every 3 hours that means the requests are failing; when they are off (the default) it is expected. Every lock change is logged with the report time, and the first report after a start logs every opening with its position and lock value.
- Failures double the interval per consecutive failure, capped at one hour, plus up to 10% jitter. A 429 never retries sooner than 15 minutes. Sign-in problems pause polling until a new session is saved.
- Endpoints Toyota refuses for a vehicle (403 or 404 on EV status or climate status) are parked for 12 hours, as RedLink does, so a gas vehicle or an EV without climate status does not burn requests. EV status parks at once on a 400 or 404, but only after three 403s in a row, because Toyota also answers 403 during gateway outages and one stray refusal would otherwise hide the battery for 12 hours.
- Everything inside a poll or command is caught. A poll never throws, so an API failure cannot crash the child bridge. The first failure is logged at warn level, later ones at debug, and recovery is logged once.

## Commands

A HomeKit set handler has only a few seconds, but Toyota commands are asynchronous. The handler returns at once and the command runs in the background:

1. `POST` the command (REST `v1/global/remote/command` for 17CYPLUS and 21MM, the legacy `code/value` body for 17CY, AppSync `SendRemoteCommand` for 24MM).
2. Re-read cached status up to six times at 10 second intervals. OneApp reads three times, but a 21MM bZ has taken 40 seconds or more to report a lock, and an unconfirmed lock abandons Remote Start. A transient 500 or 503 on one read moves on to the next read; a 429 or sign-in failure stops reading.
   When Toyota refuses a command with an HTTP error, the reason in the body (`message`, `errors[].message`, `status.messages[]` and similar, as in RedLink's `serverDetail`) is added to the error and logged with tokens, long opaque strings and VINs removed (`src/redact.ts`). A generic body with no reason adds nothing. At debug level the plugin also logs the header names and redacted body of every non-GET request, so a refused command can be compared with RedLink's.
3. If the report matches, HomeKit settles. If not, or if reads are still failing, the target returns to the reported state and a warning is logged. The lock does not claim to be locked on the strength of an accepted request.

Toyota can show a lock as done before the car uploads its own report. When the confirming report is older than the request, HomeKit still settles, and the next newer report is checked: a match is logged, and a mismatch is logged as a warning and shown like any other report. This costs no extra request.

One command runs at a time. A repeat of the command already running (a second tap, or Siri retrying) is absorbed quietly; a different command is refused and its target returns to the reported state. A rejection carried in an HTTP 200 body (for example `VEHICLE_MOVING`) is surfaced using RedLink's success-code rules: Toyota's success codes are not a closed set, so an unknown code counts as failure only when no accompanying text says it succeeded.

## Subscriptions and capabilities

Remote lock, unlock and start require an active Toyota Remote Connect subscription. At discovery the plugin logs the vehicle's generation, its enabled remote capability names and the subscription list Toyota returns (names and status only) so the answer for a given vehicle is visible in the Homebridge log.

## Secrets

- Credentials and the client key live only in Homebridge's `config.json`.
- The session (tokens) is in `<storage>/homebridge-toyota/session.json` and the backup logins in `backup-logins.json`, mode 0600, written atomically, by either the platform or the settings UI server. The OTP challenge file never contains a password. The settings UI reads credentials from `config.json` on the server and never sends them to the browser.
- Logs contain no tokens, passwords, keys or full VINs (last four digits only).
- Tests use synthetic payloads and mocked `fetch`. No test opens a network connection.
