<p align="center">
  <img src="assets/icon.svg" width="80" height="80" alt="Homebridge Toyota">
</p>

<h1 align="center">Homebridge Toyota</h1>

<p align="center">
  <strong>Your Toyota in the Home app as a real lock, real sensors and a real battery, with no fake accessories.</strong>
</p>

<p align="center">
  <code>Toyota North America</code> &bull;
  <code>17CY to 24MM vehicles</code> &bull;
  <code>Homebridge 1.8 and 2.x</code>
</p>

<p align="center">
  <a href="https://github.com/oliverames/homebridge-toyota/releases/latest">
    <img src="https://img.shields.io/github/v/release/oliverames/homebridge-toyota?style=flat-square&color=f5a542" alt="Release">
  </a>
  <a href="https://github.com/oliverames/homebridge-toyota/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/oliverames/homebridge-toyota/ci.yml?branch=main&style=flat-square&color=f5a542&label=CI" alt="CI">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-f5a542?style=flat-square" alt="License">
  </a>
  <a href="https://www.buymeacoffee.com/oliverames">
    <img src="https://img.shields.io/badge/Buy_Me_a_Coffee-support-f5a542?style=flat-square&logo=buy-me-a-coffee&logoColor=white" alt="Buy Me a Coffee">
  </a>
</p>

---

Homebridge Toyota is a Homebridge platform plugin that puts a Toyota North America vehicle into Apple HomeKit using services HomeKit already understands: a lock for the doors, a contact sensor for each opening the car reports, and a battery for an EV. On Homebridge 2 it can publish the car over Matter too, or only over Matter. Ask Siri whether the car is locked, get a Home notification when the hatch is left open, or lock it from Control Center. It talks to Toyota's Connected Services API (the backend behind the Toyota app) and handles the emailed sign-in code from the Homebridge settings page.

Unofficial. Not affiliated with, endorsed by, or supported by Toyota.

## Why this exists

The Toyota app knows whether your doors are locked, but HomeKit doesn't, so the car sits outside every scene, automation and "is everything locked?" check you've built for the house. Existing car bridges tend to fill that gap with switches and fake lights that clutter the Home app and confuse Siri.

This plugin takes the opposite approach. Everything it adds is a native HomeKit service or Matter device type with honest state:

- **Unknown stays unknown.** If Toyota hasn't reported a lock state, HomeKit says so instead of guessing.
- **Commands are confirmed, not assumed.** After a lock or start, the plugin waits for the vehicle's next report before HomeKit changes state.
- **The car is rarely woken up.** It reads Toyota's cached report and asks the car for a fresh one only when that report is stale, which protects the 12 V battery and Toyota's rate limits.
- **Remote Start is the one exception.** HomeKit has no remote-start service, so it's opt-in and off by default: a fan named Climate on an electric car, a switch on others.

The client logic is a TypeScript port of the Toyota module in RedLink, my iOS Toyota app, so the endpoints, headers and parsing rules come from code that already runs against Toyota's API every day.

## Quick start

Requires Homebridge `^1.8.0 || ^2.0.0`, Node `^22 || ^24`, and a Toyota North America account with the vehicle linked. Remote lock and start need a Remote Connect subscription.

Install the latest release where Homebridge runs:

```sh
npm install -g https://github.com/oliverames/homebridge-toyota/releases/download/v0.9.3/homebridge-toyota-0.9.3.tgz
```

Then add the platform in the Homebridge UI, or in `config.json`:

```json
{
  "platform": "Toyota",
  "name": "Toyota",
  "username": "you@example.com",
  "password": "your Toyota password",
  "apiKey": "current OneApp client key",
  "remoteStart": { "enabled": true },
  "_bridge": { "username": "0E:12:34:56:78:9A", "port": 36422 }
}
```

Open the plugin's settings page, click **Sign in / Send code**, enter the code Toyota emails you, and click **Verify**. The plugin picks up the session within 30 seconds, without a restart.

## What it adds to HomeKit

| Toyota data | HomeKit service | Notes |
| --- | --- | --- |
| Door and hatch locks | Lock Mechanism "Doors" | Real lock state for both, or doors only with `combineLocks: false`. Lock and unlock send the remote command and confirm from the vehicle's next report. |
| Doors, trunk or hatch, hood, windows, moonroof | One Contact Sensor each | Only for openings the vehicle reports a position for. |
| EV charge level | Battery "EV Battery" | Includes low battery and charging. Fuel level is never exposed. |
| Charging cable | Contact Sensor "Charging Cable" | Closed while plugged in. Updates when Toyota's charge data does. |
| Remote hazard lights | HomeKit's Identify | Identify flashes the hazard lights for about 10 seconds. No tile. |
| Remote Start (opt-in) | Fan "Climate" on an electric car, Switch "Remote Start" on others | Off by default. Prepares the vehicle first; see below. |

Run the plugin in its own [child bridge](https://github.com/homebridge/homebridge/wiki/Child-Bridges) (the `_bridge` block above) so a Toyota outage or restart never touches your other accessories.

## The car as one Matter device (experimental, Homebridge 2)

On Homebridge 2 the plugin can also publish the car over Matter: one door lock that carries the EV battery, the doors, windows, hatch and hood, the charging cable and At Home. Climate or Remote Start is a second tile. What Matter adds is an auto-lock setting in the Home app: open the lock's settings and look for **Automatically Lock After**. Home shows no such setting for the HomeKit lock.

### Set it up

1. Turn on Matter for the plugin's child bridge, with a port nothing else uses, and restart Homebridge:

   ```json
   "_bridge": { "username": "0E:12:34:56:78:9A", "port": 36422, "matter": { "port": 5541 } }
   ```

2. In Home, add the Matter bridge with the pairing code Homebridge shows for it. The car now appears twice, once from HomeKit and once from Matter. Both control the car and show the same state.
3. To keep only the Matter one, set `homekitAccessory` to `false` and restart Homebridge. The plugin removes the HomeKit accessory after the Matter device is published.
4. In Home, remove the plugin's old HomeKit bridge, which is now empty. Keep the Matter bridge: the car is behind it. The two can have nearly the same name, so check which one lists the car.

Removing the HomeKit accessory also removes its room, scenes and automations. You give up the fresh report when you open Home (`wakeOnHomeAppOpen`), a separate Hatch Lock, sensors named for you, and the jammed and fault indications.

### Choose how it looks

- `matter.climate`: Climate or Remote Start as its own tile (`separate`), in the car's tile (`combined`), or not in Matter (`off`). Combined, Home shows All Off on the car's tile instead of Locked.
- `matter.sensors`: `false` publishes only the lock.

### What to expect

- Home gives every sensor the car's name, so rename them in the car's settings. The names are kept after a restart.
- After a Homebridge restart, Home can take a few minutes to show added or removed sensors.
- The plugin waits up to a minute for the car's first report before it publishes. A sensor the car first reports later is added at the next Homebridge restart.
- **Automatically Lock After** is the plugin's `autoLock` setting. A change in Home is saved to the Homebridge settings, and a change there shows in Home. The plugin does the locking, so its checks still apply: it never locks while a door, the hatch or the hood is open, or while the car is on or moving. Turning it off in Home turns off the plugin's auto-lock.

## Remote Start that gets the car ready first

Turning on Remote Start (Climate on an electric car) doesn't just fire the engine. It makes sure the car is in a state you'd want to start it in. Each step is skipped when the vehicle already satisfies it:

1. **Check.** If a door, the hood, or the hatch is physically open, nothing is sent and the control returns to off. The log says which one.
2. **Lock** the doors if any are unlocked.
3. **Close** open windows and the moonroof, and lock the hatch, when the vehicle reports those remote capabilities. These commands don't exist on 17CY vehicles.
4. **Confirm** each step from the vehicle's next reports before moving on. A refused or ineffective step abandons the start, with the reason in the log.
5. **Start** the engine. Climate uses whatever is saved in the Toyota app.

Set `remoteStart.prepare` to `false` to start immediately instead. Toyota allows about two remote starts per ignition cycle.

## Configuration

| Option | Required | Default | Description |
| --- | --- | --- | --- |
| `username` | Yes | (none) | Toyota account email. |
| `password` | Yes | (none) | Toyota account password. |
| `apiKey` | Yes | (none) | Toyota OneApp client key, sent as `X-API-KEY`. Not bundled; see below. |
| `vin` | No | all vehicles | Expose only this VIN. |
| `generation` | No | reported by Toyota, else `21MM` | `17CY`, `17CYPLUS`, `21MM` or `24MM`. |
| `pollIntervalMinutes` | No | `5` | Minimum 5. Backs off automatically on errors. |
| `vehicleName` | No | Toyota nickname | What HomeKit and Siri call the car, for example `Oliver’s Car`. Every tile name starts with it; names changed in the Home app are kept. |
| `home` | No | none | `latitude`, `longitude` and `radiusMeters` (default 150) for an At Home occupancy sensor driven by the car's reported position. |
| `debug` | No | `false` | Show the plugin's detailed log lines (every request with status and timing, token refreshes, a summary after each update) in the normal log, marked `[debug]`. |
| `autoLock.enabled` | No | `false` | Lock the doors when they have been reported unlocked for `autoLock.afterMinutes` (default 10) with the car parked, closed and idle. The Home app can change it or turn it off for the Matter lock, and other HomeKit apps can if they show a lock's auto-lock timeout. The change is saved to these settings too. See the design notes for its limits. |
| `chargingRefreshMinutes` | No | `30` | While charging, ask the car for a fresh charge level this often. Minimum 15; `0` turns it off. |
| `doorCheckOnCharge` | No | `false` | Opt-in. When charging starts, ask the car for one fresh door report, so a car left unlocked at plug-in shows up within minutes. Needs `exposeBattery`. |
| `wakeOnHomeAppOpen` | No | `false` | Opt-in. When the Home app shows the car and its report is 15+ minutes old, ask the car for a fresh one. At most eight a day. Needs the HomeKit accessory. Each request wakes the car (12 V battery, rate limits). |
| `staleReportHours` | No | `0` | Opt-in. Once Toyota's report from the car is this many hours old, ask the car for a fresh one, at most once per this interval. Each request wakes the car (12 V battery, rate limits). Minimum 3 when set; `0` (default) turns it off. |
| `combineLocks` | No | `true` | One lock for the doors and the hatch: it locks and unlocks both, and reads unlocked when either is. `false` shows a separate Hatch Lock. |
| `exposeOpenings` | No | `true` | Contact sensors for doors, windows, trunk, hood and moonroof. |
| `exposeBattery` | No | `true` | Battery service when a charge level is reported. |
| `chargingCable` | No | `true` | Contact sensor for the charging cable, for EVs that report it. Needs `exposeBattery`. |
| `homekitAccessory` | No | `true` | `false` leaves only the Matter device. Ignored when Matter is off for this bridge. |
| `matter.sensors` | No | `true` | Put the sensors and EV battery on the Matter device, not only the lock. |
| `matter.climate` | No | `separate` | Climate or Remote Start over Matter: `separate`, `combined` or `off`. |
| `remoteStart.enabled` | No | `false` | Adds Remote Start: a Climate fan on an electric car, a switch on others. |
| `remoteStart.style` | No | `auto` | `fan` shows Climate, `switch` shows Remote Start. `auto` is a fan on an electric car. |
| `remoteStart.prepare` | No | `true` | Lock, close and check the vehicle before starting. |
| `graphqlApiKey` | 24MM only | (none) | AppSync key for 24MM remote commands. |
| `oneTimePasscode` | No | (none) | Fallback when the settings page isn't available. Clear it after use. |
| `appVersion` | No | `3.5.0` | `X-APPVERSION` header. |

### The client key

Toyota rotates the OneApp client key every few months. When it does, sign-in still works but every request returns `APIGW-403`. Once that has survived three fresh sign-ins in a row (a single 403 can be a passing Toyota outage), the log says the key has most likely been rotated. The current value can be read from the Toyota OneApp Android APK (decompile it with a tool such as jadx and look at `NetworkDataProviderIml.apiKey()`). Paste it into `apiKey` and restart the child bridge. No plugin release is needed.

### Signing in

Toyota may email a one-time code the first time you sign in. The settings page handles it without restarts: save your email, password and key, click **Sign in / Send code**, enter the code, and click **Verify**. Keep the page open between the two steps, because the pending challenge lives in its memory. The session is saved to `<Homebridge storage>/homebridge-toyota/session.json` with owner-only permissions and refreshes silently after that. Each sign-in also saves up to five backup logins in `backup-logins.json`, next to it. If Toyota rejects the saved sign-in, for example after a crash or timeout during a renewal, a backup takes over without a new code. The log warns when one or none is left; signing in again gets a new set. The page never displays your password, key, tokens or code.

## Behavior and limits

- **Data is Toyota's cached report.** Between the car's own uploads, lock state can be hours old on a parked car. Waking the car for a fresh report is opt-in (`staleReportHours`, minimum 3, `wakeOnHomeAppOpen`, or `doorCheckOnCharge`): each request wakes the car, at a cost to the 12 V battery and Toyota's rate limits. Three other paths wake the car outside those opt-ins: a lock, unlock, window or hatch command the car has not reported after a minute gets one fresh-report request; `chargingRefreshMinutes` (on by default at 30 minutes while charging; `0` turns off all EV refresh wakes) and auto-lock evidence wakes when `autoLock.enabled` is on (at most 3 per unlock, 15 minutes apart). The plugin logs each lock change with the time the car sent it, so a stale-looking tile reads as old data, not a parsing error.
- **Failures back off.** Polling backs off up to an hour, and an HTTP 429 waits at least 15 minutes. Wrong credentials or a pending code pause polling until you sign in again.
- **History is kept.** The plugin's own events, warnings and errors (not debug lines) also go to `<Homebridge storage>/homebridge-toyota/history.log`, up to about 2 MB, because Homebridge truncates its log.
- **Refusals are explained.** When Toyota rejects a command, the log shows Toyota's own reason with tokens and VINs removed.
- **Not supported:** fuel level, tire pressure, trips, climate settings, hazard switches, horn and charging control. [docs/design.md](docs/design.md) explains each decision.

**Verified live** on a 21MM bZ: sign-in with an emailed code, status polling, door lock and unlock, the hazard flash, engine start and engine stop, plus lock and unlock over Matter. Starting Climate over Matter, the window, moonroof and hatch preparation commands and 24MM vehicles are implemented but not confirmed on a real car. Reports from other models are welcome in [Issues](https://github.com/oliverames/homebridge-toyota/issues).

## Architecture

```
src/
  auth.ts        ForgeRock login, emailed-code challenge, token refresh
  client.ts      Request headers, routes, refresh-and-retry, 24MM GraphQL commands
  envelope.ts    Response envelope and Toyota success-code rules
  parse.ts       Vehicle list, door and opening status, EV status, capabilities
  state.ts       Pure mapping from Toyota data to HomeKit values
  controller.ts  Poll, command and Remote Start preparation logic (no HomeKit imports)
  poller.ts      Backoff and the poll loop
  history.ts     Event history file
  ui.ts          Sign-in handlers behind the settings page
  autolock.ts    When to lock by itself, and the checks before it does
  accessory.ts   HomeKit services
  matterlock.ts  The car as a Matter lock, and Climate as its own device
  matterparts.ts Sensors, battery and Climate as Matter parts
  platform.ts    Homebridge platform, discovery, accessory lifecycle
homebridge-ui/
  server.js           Custom settings UI server
  public/index.html   Sign in / Send code, Verify, and session status
```

The controller has no HomeKit imports, so the vehicle logic is tested on its own against a stateful fake vehicle. The full reasoning, including the options that were rejected, is in [docs/design.md](docs/design.md).

## Development

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm pack        # produces the installable tarball
```

Tests use mocked `fetch` and synthetic payloads and never contact Toyota. CI runs the same steps on Node 22 and 24 for every push to `main`.

---

<p align="center">
  <a href="https://www.buymeacoffee.com/oliverames">
    <img src="https://img.shields.io/badge/Buy_Me_a_Coffee-support-f5a542?style=for-the-badge&logo=buy-me-a-coffee&logoColor=white" alt="Buy Me a Coffee">
  </a>
</p>

<p align="center">
  <sub>
    Built by <a href="https://ames.consulting">Oliver Ames</a> in Vermont
    &bull; <a href="https://github.com/oliverames">GitHub</a>
    &bull; <a href="https://linkedin.com/in/oliverames">LinkedIn</a>
    &bull; <a href="https://bsky.app/profile/oliverames.bsky.social">Bluesky</a>
  </sub>
</p>

<p align="center">
  <sub>Toyota is a trademark of Toyota Motor Corporation, used here only to describe compatibility.</sub>
</p>
