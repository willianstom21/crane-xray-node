# crane-xray-node

A Node.js supervisor that runs [Xray-core](https://github.com/XTLS/Xray-core)
as a VLESS + WebSocket proxy, packaged for Crane Cloud's MIRA zip deploy
(no Docker).

## What it does

- `server.js` is a supervisor only — it does **not** listen on any port
  itself. On boot it:
  1. Downloads the pinned official Xray-core release
     (`v26.11.9`, `Xray-linux-64.zip` from GitHub) if `./xray` is not
     already present, and extracts the `xray` binary using a Node
     standard-library-only zip reader (no npm dependencies, no external
     `unzip` binary needed).
  2. Renders `config.json` from `config.json.template`, substituting the
     `UUID` environment variable. It exits immediately with a clear log
     line if `UUID` is unset or malformed.
  3. Spawns `./xray run -config config.json`, forwards its logs, and
     restarts it with backoff (1s → 30s cap) if it ever exits.
- Xray listens on **0.0.0.0:8080**, protocol **VLESS**, transport
  **WebSocket**, path **`/tk-rail`**, with a single `freedom` outbound.
  TLS is expected to be terminated by the platform in front of the app.

## Required environment variables

| Name   | Required | Purpose                                |
| ------ | -------- | -------------------------------------- |
| `UUID` | yes      | The VLESS client UUID for the inbound. |

The UUID is never hardcoded in this package; it is injected at runtime
through the environment.

## Files

- `package.json` — `npm start` runs `node server.js`; no dependencies.
- `server.js` — the supervisor described above.
- `config.json.template` — Xray config template (`__UUID__` placeholder).
- `README.md` — this file.

## Client side

Connect with any VLESS client:

- Address: the app's `*.renu-01.cranecloud.io` domain
- Port: 443 (platform TLS) → forwarded to the app on 8080
- UUID: the same value set in the `UUID` environment variable
- Transport: WebSocket, path `/tk-rail`, TLS on

## Health-check front (Lixev)

`server.js` listens on the public port (`PORT` env, default 8080):
plain HTTP requests get `200 ok` (platform launch/health probes),
WebSocket upgrades on `/tk-rail` are forwarded to Xray on
`127.0.0.1:18080`. Without this, Lixev's HTTP launch confirmation
fails because Xray's WS entry does not answer plain HTTP with 200.
