# doimus-roborock

Roborock vacuum cleaners, over the Roborock cloud and — when you give it the
vacuum's LAN address — directly over the local network.

> The plugin signs in with your Roborock app account; your credentials are stored encrypted by your Doimus hub.

## Setup

1. Install via hub: `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-roborock", "source": "github", "native": true`
2. Requires Roborock account credentials (email + password).

## Config

| Field | Type | Description |
|---|---|---|
| `email` | string | Roborock account email |
| `password` | string | Roborock account password |
| `baseURL` | string | The Roborock cloud region your account lives in. An account only exists in one region — if the chosen one does not work, the plugin tries the others on its own. |
| `verificationCode` | string | Only for accounts with two-step verification: the code Roborock emails you. Single-use — the plugin caches the session afterwards, so it is needed once. |
| `localHosts` | string | Override the LAN address of the vacuum. Leave empty and the plugin looks the address up itself. |
| `country` | string | Only if Roborock's account lookup does not answer: the two-letter country code of the account, e.g. `IT`. The plugin normally reads it from the vendor. |
| `countryCode` | string | The numeric country code that goes with it, e.g. `39`. Also read from the vendor normally. |
| `pollInterval` | int | Poll interval in seconds (default: 60) |
| `skipDevices` | string | Comma-separated device ids to exclude |

## Local control

The vacuum keeps a TCP server open on port **58867**; the plugin drives it over the LAN and falls back to the cloud only when the vacuum is asleep. The LAN address is looked up from the cloud on the first command (`localHosts` overrides a stale answer), and the local link needs the device's `localKey`, so the first sign-in is still a cloud sign-in.

## Running without the cloud

Cloud-issued device data (id, name, model, `localKey`, address) is cached in `doimus-roborock-devices.json` (mode `0600`) in the hub's data directory, so the plugin can run from that inventory when the cloud is unreachable.

## Two-step verification

For accounts with two-step verification, request a code via `POST /api/v1/plugins/{id}/action` with `{"action": "requestCode"}`, put it in `verificationCode`, and save; the code is needed once because the session is cached afterwards.

## Devices

Each vacuum is registered as a single `vacuum` device that carries the controls and the battery reading.

| Device | Type | Capabilities |
|---|---|---|
| Vacuum | `vacuum` | `on`, `paused`, `charging`, `fan_power`, `charge`, `dust_collection`, `washing`, `error_code`, `map_name`, `room`, `carpet_mode`, `child_lock`, `sound_volume`, `battery`, `battery_low`, `empty_bin`, `wash_mop`, `find_me`, `clean_room` |

### Map picture

The plugin fetches the vacuum's active map over the cloud map channel, renders
a clean-room floor-plan PNG (rooms in distinct colours, dock and robot markers),
caches it under `$DOIMUS_DATA/doimus-roborock-map-<duid>.png` and publishes it
as the device's `map_latest` image (refreshed at start and every 10 minutes).
The mobile vacuum detail sheet shows the latest map above its controls.

Based on [homebridge-roborock-vacuum](https://github.com/tasict/homebridge-roborock-vacuum) (MIT).
The local transport follows [python-roborock](https://github.com/Python-roborock/python-roborock) (Apache-2.0).
The clean-room map container layout was referenced from [vacuum-map-parser-roborock](https://github.com/PiotrMachowski/Python-package-vacuum-map-parser-roborock) (Apache-2.0).

## License

Released under the [Apache License 2.0](LICENSE.md).
The Doimus name and logo are trademarks and are not licensed under this license.
