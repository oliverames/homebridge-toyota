# Changelog

## 0.9.3 - 2026-12-24

- Signing in now also saves up to five backup logins. Toyota's saved sign-in works once per renewal, so one lost answer (a Toyota timeout, a network drop, a crash) used to end it and ask for a new emailed code. Now a backup takes over by itself. To get backups, sign in once from the settings page after updating.
- The log says when a backup takes over and how many are left, and warns when one or none remains. Backups are renewed before they expire.
- A renewed sign-in is forced to disk, so a crash or power cut right after a renewal no longer brings back the used-up one.

## 0.9.2 - 2026-12-22

- When Toyota's sign-in server fails or times out during a token refresh, the plugin tries once more after 3 seconds instead of waiting for the next update. A lost answer can cost the saved sign-in, and then Toyota asks for a new emailed code.
- Fixed: when Toyota asked for a one-time code, the log said to put it in the config and restart, which sends another code. It now points to Sign in / Send code on the settings page.

## 0.9.1 - 2026-12-22

- The README explains how to move the car to Matter and end up with one car in Home, including removing the empty HomeKit bridge.
- Fixed: with `homekitAccessory` off, the startup line in the log still said the car is asked for a fresh report when Home opens. That needs the HomeKit accessory.

## 0.9.0 - 2026-12-21

- The Matter device is now the whole car, not only the lock: the EV battery, each door, window, hatch and hood, the charging cable and At Home are parts of it, and Climate or Remote Start is its own Matter device. A lock paired with 0.8 keeps its pairing.
- On an electric car, Remote Start is now a fan named Climate, in HomeKit and Matter, because that is what it runs. The old switch is removed, along with any scene or automation that used it; set `remoteStart.style` to `switch` to keep it. Cars with an engine keep the Remote Start switch.
- New settings: `homekitAccessory` (turn off to use only the Matter device), `matter.sensors` (lock only, or everything), `matter.climate` (its own tile, combined with the car, or not in Matter) and `remoteStart.style` (automatic, fan or switch).
- The Matter lock shows as unknown when Toyota sign-in fails or the last report is too old, instead of keeping its last state. Identify on the Matter device flashes the hazard lights.
- Fixed: after a restart, an old auto-lock delay saved by Homebridge's Matter bridge could replace the current one.

## 0.8.1 - 2026-12-21

- Fixed: the Matter lock could show Locked after a lock command that failed. A failed command now reports as failed, and the lock always returns to what the car last reported.

## 0.8.0 - 2026-12-21

- Experimental Matter lock: on Homebridge 2 with Matter turned on for the plugin's child bridge, the doors are also a Matter door lock. Its auto-relock time is the plugin's auto-lock setting, so the Home app's Auto-Lock setting changes it, and it stays in sync with Homebridge.

## 0.7.2 - 2026-12-21

- A change to auto-lock in HomeKit is also written to the plugin's Homebridge settings, so the two stay the same. Nothing else in `config.json` changes.

## 0.7.1 - 2026-12-21

- The car's lock carries HomeKit's own auto-lock timeout. Apps that show it can change the auto-lock delay or turn auto-lock off without a Homebridge restart. A change made there lasts until the Homebridge auto-lock setting itself is changed, and it starts the unlocked count again.

## 0.7.0 - 2026-12-21

- Auto-lock no longer treats a door, hatch or hood with no reported position as closed. It asks the car for a full report first, and logs a warning instead of locking if the car never says.
- Auto-lock acts when its delay ends instead of at the next regular update, which could be 5 minutes later.
- A lock or unlock that Toyota shows as done before the car has reported is checked against the car's next report, and a mismatch is logged.
- New Charging Cable contact sensor, closed while plugged in. `chargingCable: false` removes it.
- HomeKit's Identify flashes the hazard lights for about 10 seconds, on vehicles with the remote hazard command.
- The plugin keeps its own event history in `homebridge-toyota/history.log`, since Homebridge truncates its log.

## 0.6.0 - 2026-12-21

- The doors and hatch are now one lock in HomeKit. It locks and unlocks both, reads unlocked when either one is, and auto-lock covers both. Set `combineLocks: false` to keep a separate Hatch Lock; otherwise that tile is removed, along with any automation that used it.
- A lock the car has not reported within a minute no longer shows as Jammed straight away. The plugin asks the car for a fresh report and waits about two more minutes for it first. This also applies to unlock, window and hatch commands.
- A refused EV charge refresh, including a rate limit (HTTP 429), no longer pauses status updates or skips auto-lock. The next refresh waits its usual interval.
- The "Toyota update failed" message no longer repeats an older, unrelated error.
- New opt-in `doorCheckOnCharge`: when charging starts, ask the car for one fresh door report, so a car left unlocked at plug-in shows up within minutes.
- A door wake no longer refreshes an EV snapshot that is under 5 minutes old, which saves requests against Toyota's rate limit.

## 0.5.3 - 2026-12-11

- Log redaction now covers keyed `vin`, `latitude`, `longitude`, `lat`, `lng`, `otp` and `passcode` values as well as lowercase VINs, while avoiding over-redaction of ordinary words, partial key names, and closing delimiters in JSON or log lines.
- Setting `chargingRefreshMinutes: 0` now also skips the best-effort EV snapshot refresh during door wakes.
- The daily Home-app interest-wake cap is persisted across restarts, and all remaining wake paths are disclosed in the config schema and documentation.

## 0.5.2 - 2026-12-10

- Waking the car for a fresh report is now opt-in. `staleReportHours` defaults to `0` (off) and `wakeOnHomeAppOpen` to `false`, where they were 3 hours and on. Existing installs that never set those keys stop waking the car until they opt in: set `staleReportHours` to 3 or more, or `wakeOnHomeAppOpen` to `true`. Each wake costs 12 V battery and can draw Toyota rate-limit (HTTP 429) responses, which is why the plugin no longer spends them by default. Charging and auto-lock wakes are unchanged.
- Error paths go through the same log redaction as normal logging: the controller's `describe()` output (including VIN-path filesystem errors), token-refresh and session-save errors in the client, and unexpected commands in the accessory. Passwords, tokens, client keys, GUIDs, device IDs and full VINs cannot reach the log through those paths either.

## 0.5.1 - 2026-11-27

- Auto-lock treats the car reporting off as parked. Telemetry speed is unavailable on the 21MM bZ and a position needed two fresh reports 10 minutes apart; "off" is read every poll, and the owner noted people rarely sit in a car that is off. Speed above zero, or a position that moved since the unlock, still vetoes. Every other guard is unchanged: the unlocked time, closed doors, hatch and hood, climate off, the HomeKit-unlock grace, cooldown and attempt cap, and Toyota's own refusal while moving or with a key inside.

## 0.5.0 - 2026-11-27

- `vehicleName` sets what HomeKit and Siri call the car ("Oliver’s Car"); every tile starts with it, so in a room of the same name the Home app shows plain "Doors", "Hatch Lock", "Front Doors". Toyota's generic sensor labels are clearer ("Front Doors", "Rear Doors", "Windows"), and the hatch lock is "Hatch Lock" so it no longer shares a name with the hatch sensor. The plugin remembers which names it set: changing `vehicleName` renames those, and a name set in the Home app is never touched.
- At Home occupancy sensor (`home` latitude, longitude, radius). On while the car's last reported position is within the radius, for Home automations when the car arrives or leaves. The position comes from the status report the plugin already reads; coordinates are never logged.
- A lock that fails (refused, or accepted but never confirmed, including an auto-lock attempt) shows the Doors as Jammed, the Home app's native alert, until the car reports them locked, a new lock or unlock is sent, or an hour passes.
- Auto-lock works without telemetry. Toyota answers telemetry with HTTP 403 for a 21MM bZ (2026-11-27), so 0.4.x auto-lock could never confirm the car was parked. The car now also counts as parked when a fresh position is within 50 m of where the doors were first seen unlocked; a car that moved starts the episode over. Telemetry is still used where available and is parked for 12 hours after a refusal.
- Optional reads (telemetry) no longer retry through a token refresh on 403. A steady permission 403 used to force refreshes and could, after three, wrongly warn that the client key was rotated.

## 0.4.3 - 2026-11-27

- The EV charge level updates while charging. Toyota keeps it in a separate EV snapshot that the door refresh never touches, so on 2026-11-27 HomeKit stayed at the 7% the car reported when it was plugged in. While charging, the plugin now asks for a fresh EV snapshot (`v2/electric/realtime-status`, with RedLink's v1 fallback) once the snapshot is `chargingRefreshMinutes` old (default 30, minimum 15, `0` off), then reads it for about two minutes. Every door refresh also refreshes the EV snapshot, best effort.
- The EV snapshot's own report time (`vehicleInfo.acquisitionDatetime`) is read and shown in each update's summary.

## 0.4.2 - 2026-11-27

- Logging covers every part of the plugin. Always logged: a startup summary of the settings in effect, every HomeKit request, each opening opened or closed, charging started or stopped, the engine or climate turning on or off, command confirmation times, and full sign-ins. Debug lines add every Toyota request with its status and duration, network failures by kind, each token refresh with the remaining sign-in lifetime, a summary after every update, auto-lock's reasoning, and backoff and fast-polling decisions.
- New `debug` setting shows those debug lines in the normal log, marked `[debug]`, without restarting Homebridge in debug mode.
- A test checks that no log line or error message carries a password, client key, token, guid, device id or full VIN.

## 0.4.1 - 2026-11-27

- A "jwt expired" answer from Toyota always refreshes the token, even inside the 5-minute forced-refresh cooldown, which exists for outage 403s. On 2026-11-25 such an answer failed the poll instead.
- The settings page shows how long the saved sign-in lasts if it is never refreshed (the refresh token's own expiry; Toyota's run 90 days and renew on every refresh).
- Home hub reads in the first two minutes after a start no longer count as someone opening the Home app, so a restart does not spend a fresh-report request.

## 0.4.0 - 2026-11-27

HomeKit
- Every service is named after the vehicle ("Odysseus Doors", "Odysseus Hatch", "Odysseus Remote Start", "Odysseus EV Battery", "Odysseus Window"), with `ConfiguredName` set so iOS and Siri use it. A name you set in the Home app is never overwritten: `ConfiguredName` is written only while it is empty. The vehicle name also keeps "Window" or "Door" from colliding with the house's own sensors.
- The Doors lock is the primary service, so the Home tile and Siri answers follow it. The accessory's firmware revision is the plugin version.
- Contact sensors report a fault when the car's last report is over 12 hours old, matching the locks' Unknown.
- While Toyota sign-in needs attention, the vehicle answers No Response in HomeKit instead of showing stale state.
- After a restart, until Toyota answers, a lock or Remote Start tap answers No Response instead of being accepted and dropped.

Security and sign-in
- Sign-in and token requests time out after 30 seconds. A stalled sign-in server used to hold every poll and command for about five minutes.
- The settings page refuses a second Send code within a minute, so repeated clicks cannot flood the inbox with codes.
- Session and other state files are written through a per-process temporary file, since the plugin and the settings page both write the session.
- A VIN must be 17 letters and digits before it is used, because it also names the per-vehicle state files.
- A response that is not JSON is reported with its length only, never a quote of the body.

## 0.3.9 - 2026-11-27

- Auto-lock reads the engine and climate state itself when Remote Start is off, and does not lock when that state is unknown. 0.3.8 treated an unknown state as not running.
- Auto-lock re-checks after each wait and stops if a command started or an unlock from HomeKit began a new episode, so it cannot lock right after you unlock.

## 0.3.8 - 2026-11-27

- Auto-lock (opt-in, `autoLock.enabled`). Locks the doors once they have been reported unlocked for `autoLock.afterMinutes` (default 10) with the car parked: fresh zero-speed telemetry, every door, the hatch and the hood closed, engine and climate off. RedLink's limits apply: 15 minutes of grace after an unlock from HomeKit, 10 minutes between attempts, 3 attempts per unlock. It may ask the car for a fresh report up to 3 times per unlock, at least 15 minutes apart. The car refuses on its own while a key is inside.
- Telemetry (vehicle speed) is read while the doors are reported unlocked and auto-lock is on.
- No temperature sensor or thermostat: Toyota reports no measured temperature for these vehicles, only the climate target.

## 0.3.7 - 2026-11-27

- Opening the car in the Home app asks it for a fresh report when the last one is 15 minutes old or more (RedLink's app-open rule), at most eight times a day. `wakeOnHomeAppOpen: false` turns it off.
- After a command, a fresh-report request, or while the engine is running, status is read every minute for 10 minutes instead of every 5, so the car locking itself or a remote start ending shows up quickly.
- A Hatch lock appears in HomeKit when the vehicle has the remote hatch command and reports a hatch lock value. It sends `trunk-lock` and `trunk-unlock`.
- Locks show Unknown when the car's last report is more than 12 hours old, instead of a confident state from old data.
- The first report after a start logs every opening with its position and lock value.

## 0.3.6 - 2026-11-27

- Stale reports are refreshed. Toyota serves the car's last upload, and on 2026-11-27 the plugin started on a report 3 hours 14 minutes old. Once the report is `staleReportHours` old (default and minimum 3, `0` turns it off) and no request went out within that time, the plugin asks the car for a fresh report (`refresh-status`, as RedLink does since 2026-11-15) and watches for it for about two minutes. Each request wakes the car, so the last request time is saved per vehicle and survives restarts; a parked car gets at most about eight a day. A wake sent by RedLink or the Toyota app shows up as a fresh report, so none is added on top. Not available on 24MM vehicles.
- The report time is now read as a timestamp too (`occurrenceDate`, then `lastTimestamp`, ISO or epoch), never from the envelope's server `timestamp`.

## 0.3.5 - 2026-11-27

- Each change in the reported door lock state is logged at info level with the time the vehicle uploaded that report (Toyota's `occurrenceDate`). When the lock state is unknown, the line names each door and whether it carried a lock value. Toyota serves the car's last upload, which can be hours old, so this shows whether a HomeKit lock tile that looks wrong came from a stale report or from parsing.

## 0.3.4 - 2026-11-17

- The EV battery read is parked for 12 hours only after three 403s in a row (a 400 or 404 still parks it at once). One 403 during a Toyota outage used to hide the battery for 12 hours.

## 0.3.3 - 2026-11-17

Fixes for the failures logged on 2026-11-16 and 2026-11-17, when Toyota answered 500, 503, 403 and 429 in bursts.

- A 401 or 403 forces a token refresh at most once every 5 minutes. Each forced refresh is a request to Toyota's sign-in server, and back-to-back refreshes during a gateway outage were what drew its HTTP 429s.
- The "client key has most likely been rotated" warning now needs three refreshed-and-still-refused requests in a row. It fired twice from a single passing 403, and the same key worked ten minutes later both times. The settings page still reports it on the first refusal.
- Commands are confirmed over six status reads (one minute) instead of three. A 21MM bZ took 31 seconds to report a lock, so Remote Start abandoned itself after Toyota had accepted the lock.
- A single 500 or 503 while confirming no longer abandons the command; the next read is tried. The status read that starts Remote Start preparation gets one retry after 5 seconds. A 429 or sign-in failure still stops at once.
- A repeat of the command already running (a second tap, or Siri retrying) is absorbed quietly instead of being logged as a failure and resetting the switch.

## 0.3.2 - 2026-11-14

- Public release under the MIT license, with a new README, an original icon, and a GitHub release tarball for installation.
- Design notes now record what was verified against a live 21MM bZ and no longer reference private repositories.

## 0.3.1

- Remote Start on 21MM EVs now uses `engine-start`/`engine-stop` on `v1/global/remote/command`, and confirms with engine status. Live test on 2026-11-14 (21MM bZ): `v2/electric/command` `startClimate` answered a bare HTTP 400 every time, while `engine-start` was accepted, engine status reported running within 20 seconds, and `engine-stop` stopped it. pytoyoda reports the same for the bZ4X. The EV climate route remains for 24MM EVs, where it is unverified.
- Toyota limits remote starts to about two per ignition cycle, so a failed or repeated attempt can use up the allowance until the car is driven.

## 0.3.0

- Remote Start now prepares the vehicle first (issue #3), on by default; set `remoteStart.prepare` to `false` to start immediately. It reads status and refuses, with a logged reason, if a door, the hood or the hatch is open. Otherwise it locks unlocked doors, closes open windows and the moonroof where the vehicle reports the capability (`power-window-close`, `sunroof-close`), and locks an unlocked hatch (`trunk-lock`). Each step is skipped when already satisfied, confirmed from status like a lock, and a refused or unconfirmed step abandons the start and returns the switch to off.
- The hatch or trunk lock token is now parsed for the trunk opening (door lock state still counts doors only).
- When Toyota refuses a command with an error body that carries a reason, the log and error message now show that reason, with tokens, long opaque strings and VINs removed. Debug logging shows the header names and redacted body of each non-GET request.
- `x-correlationId` is now an uppercase UUID, as RedLink sends it.
- The `startClimate` request is pinned by a unit test against RedLink's request factory. That comparison found no difference in URL, headers or body, so the HTTP 400 on EV climate start from the 2026-11-14 live test is not explained by the request shape. See the notes in issue #3.

## 0.2.0

- Added a Homebridge custom settings UI. **Sign in / Send code** starts the Toyota login with the saved email, password and client key, **Verify** completes it with the emailed code, and a status line shows the account, vehicle count and session age. No restart is needed (issue #2).
- Verifying writes the same `session.json` the platform already uses. The platform reloads it when the file changes, and a poller that paused for a sign-in problem resumes within 30 seconds of a new session.
- The settings page never returns passwords, tokens, keys or codes to the browser.
- The `oneTimePasscode` config field remains as a fallback.
- Added `@homebridge/plugin-ui-utils` as a dependency.

## 0.1.0

- First release: native HomeKit lock, contact sensors, EV battery and optional Remote Start for Toyota North America vehicles.
