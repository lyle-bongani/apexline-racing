# APEXLINE — Browser Multiplayer Racing (Phase 1 MVP)

A lightweight, low-latency browser multiplayer racing game inspired by *Need for Speed: Most Wanted*, *Need for Speed: No Limits*, and *Blur*. Open the 3D viewport on any desktop browser and pair smartphones over Wi-Fi or the internet as wireless swipe/touch controllers—no console, native app, or dedicated gamepad required.

---

## Project Structure

```text
apexline-racing/
├── shared/       # Deterministic arcade physics, 3 spline tracks, WebSocket protocol
├── server/       # Node.js + Express + ws room pairing, 60Hz race engine, proxy/CORS support
├── client/       # Desktop Three.js 3D viewport, QR pairing lobby, HUD & minimap
├── controller/   # Mobile landscape swipe/touch controller, haptics & telemetry bar
└── scripts/      # Automated end-to-end verification suite
```

---

## Quick Start (Build & Run)

```bash
npm install
npm run build
npm start
```

The server listens on **`http://localhost:3000`** by default (`PORT` env var supported).

---

## Testing on the Same Wi-Fi (LAN)

1. Run `npm start` on your laptop/PC.
2. Open **`http://localhost:3000`** in your desktop browser.
3. A 5-character room code and **QR code** appear in the Lobby.
4. Scan the QR code with your smartphone (or open `http://<YOUR-LAN-IP>:3000/controller/` displayed on the lobby card).
5. Rotate your phone to **landscape**:
   - **Touch Left Half**: Steer Left
   - **Touch Right Half**: Steer Right
   - **Swipe Up**: Accelerate / Nitro Boost
   - **Swipe Down**: Brake / Drift / Reverse
   - **Center Pad**: Fire collected Power-Up (`Nitro`, `EMP Bolt`, `Shield`, `Shockwave`)

> **Keyboard Fallback (Desktop):** `W/A/S/D` or `Arrow Keys` to drive, `Space` for Nitro Boost, `E` or `Shift` to fire a Power-Up.

---

## Remote Multiplayer over HTTPS / WSS (Cloudflare Tunnel)

Because mobile browsers require **HTTPS** for fullscreen mode, screen orientation lock, and secure WebSockets (`wss://`) over remote networks, use **Cloudflare Tunnel (`cloudflared`)** at zero cost—no port forwarding or VPS needed:

1. **Terminal 1** — Start the game server:
   ```bash
   npm start
   ```
2. **Terminal 2** — Start a Cloudflare Quick Tunnel:
   ```bash
   npm run tunnel
   ```
   *(Runs `cloudflared tunnel --url http://localhost:3000`)*

3. Copy the generated **`https://<random>.trycloudflare.com`** URL and open it on your desktop browser.
4. Share that URL with friends on other laptops to join your room code, or have anyone scan the lobby QR code from their phone over cellular data or remote Wi-Fi.
5. The server automatically trusts `X-Forwarded-Proto` / `X-Forwarded-For` headers, accepts `*.trycloudflare.com` origins, and keeps WebSocket connections alive with a 15-second heartbeat.

For a custom Cloudflare domain, pass `ALLOWED_ORIGINS`:
```bash
ALLOWED_ORIGINS=https://race.yourdomain.com npm start
```

---

## Cloud Deployment (Vercel Frontend + Render WebSocket Backend)

- **Repository**: `https://github.com/lyle-bongani/apexline-racing`
- **Backend Server (Render)**: Persistent Node.js WebSocket server (`https://apexline-racing-server.onrender.com`)
- **Frontend (Vercel)**: Serves `/` (Desktop 3D Client) and `/controller/` (Mobile Touch Controller) built via `npm run build:vercel` with `VITE_SERVER_URL` pointing to the Render backend.

---

## Verification & Development Scripts

- `npm run build` — Builds `shared`, `server`, `client`, and `controller`.
- `npm run verify` — Runs automated HTTP, WebSocket room pairing, controller input, reconnection, and 3-track physics checks.
- `npm run dev:server` / `npm run dev:client` / `npm run dev:controller` — Run individual Vite/tsx dev servers.

---

## Phase 2 Asset Pipeline Notes

`client/src/engine/AssetLoader.ts` wraps Three.js `GLTFLoader` + `DRACOLoader` so Blender-exported Draco-compressed `.glb` cars and track props can replace the Phase 1 procedural low-poly meshes without changing physics or networking.
