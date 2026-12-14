# Baileys Server Pro 🚀

A production-ready multi-session WhatsApp server using `@whiskeysockets/baileys`. It provides a secure REST API for sending and receiving messages, allowing easy integration with other platforms.

## ✨ Features

-   **Multi-Session:** Manages multiple WhatsApp numbers simultaneously.
-   **Persistence:** Sessions are automatically restored if the server restarts.
-   **Webhooks:** Receive incoming messages in real time.
-   **Multimedia Sending:** Support for sending images and text.
-   **Security:** Endpoints protected by API Key.
-   **Dockerized:** Easy to deploy and scale.

## ⚙️ Environment Configuration

Configure your deployment using the `.env` file in the root directory:

```bash
# Copy the example file
cp .env.example .env

# Edit with your settings
nano .env
```

### Environment Variables:
- **`PORT`** - Server port (default: 3000)
- **`NODE_ENV`** - Environment mode (default: production)
- **`API_KEY`** *(optional)* — When set, every request to a path under `/api/` must include the header `X-API-Key: <value>`. Acts as a **global (unrestricted) key** — it can reach all sessions and the key-management endpoints. Paths outside `/api/` — the dashboard (`/`, static assets), `/health`, and `/api-docs` — remain open without a key (network-layer controls restrict those). `/api/config` is also exempt because it is the Docker healthcheck target in `docker-compose.yml` and only returns the public base URL. The built-in dashboard prompts for the key once per browser session and stores it in `sessionStorage` (never written to disk). When `API_KEY` is empty the server is unauthenticated (backward-compatible default).
- **`CORS_ORIGINS`** *(optional)* — Comma-separated list of allowed `Origin` header values, e.g. `https://app.example.com,https://admin.example.com`. Server-to-server requests (no `Origin` header, e.g. from Laravel/Guzzle) are always allowed. When empty, CORS is fully permissive.
- **`NODE_OPTIONS`** — Keep `--dns-result-order=ipv4first`. The container has no IPv6, so Node must resolve IPv4 first or WhatsApp connections fail intermittently. Set in `portainer-stack.yml` so it survives redeploys.
- **`BAILEYS_LOG_LEVEL`** *(optional)* — Baileys' internal pino level (default `silent`). Accepts `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` (case-insensitive); any other value falls back to `silent` with a warning instead of crashing the server. Set `debug` briefly to see the real disconnect payload; it can contain key material, so do not leave it on.
- **`WATCHDOG_INTERVAL_MS`** *(optional)* — How often the session watchdog sweeps parked sessions (default `300000`).
- **`RETRY_COOLDOWN_MS`** *(optional)* — How long a parked session waits before the watchdog retries it (default `900000`).
- **`MAX_QUEUE_SIZE`** *(optional)* — Maximum messages queued per session while disconnected (default `100`); the oldest are dropped first. Non-positive or non-numeric values are clamped to `100`.
- **`WA_VERSION`** — **Leave empty in production** so the server follows the live WhatsApp Web client version read from `sw.js`. A pin goes stale within weeks and is rejected (405 / permanent 500 `Connection Failure`). If a pin is set, the server logs a warning whenever it differs from the live version.
- **`WA_VERSION_FETCH_TIMEOUT_MS`** *(optional)* — Upper bound in milliseconds (default `5000`) for the network lookups used while resolving the WhatsApp Web version (`sw.js` and the Baileys GitHub fallback). On timeout resolution falls through to the next source instead of blocking the connect path.
- **`SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `EMAIL_NOTIFY_TO`** *(optional)* — Operator email alerts. When **both** `SMTP_USER` and `EMAIL_NOTIFY_TO` are set, a session that parks in `needs_repair` sends one alert email to `EMAIL_NOTIFY_TO` (reusing `src/utils/notification.js`). When they are not set, alerting is disabled and a single warning is logged — the disconnect path is never blocked. Transport errors are caught and logged.
- **`WA_ALERT_DEDUPE_MS`** *(optional)* — Minimum interval in milliseconds (default `3600000`, i.e. 1 hour) between two `needs_repair` alerts for the same session, so a reconnect storm cannot send repeated emails.

#### Per-session API-key registry (`sessions/keys.json`)

In addition to the global `API_KEY`, each WhatsApp session can have its **own scoped API key** registered at runtime — no container restart needed. Keys are persisted to `sessions/keys.json` inside the named Docker volume so they survive container recreation.

**Key-resolution order** for every incoming `X-API-Key` header:
1. If it matches a key in the registry → request is **scoped** to that session only (`GET /api/sessions` returns only that session; all `/:sessionId/…` routes return 403 for any other session).
2. Else if it matches the env `API_KEY` (non-empty) → request is **global** (unrestricted, all sessions, all endpoints).
3. Else → `401 Unauthorized`.

When **both** the registry is empty **and** `API_KEY` is unset the server is fully unauthenticated (original behaviour).

**Managing session keys at runtime** (requires global `API_KEY`):

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/keys` | List all registered keys (masked — first 6 + `…` + last 4). Full keys are **never** returned. |
| `POST` | `/api/keys` | Register or rotate a key. Body: `{"sessionId":"store-1","key":"<secret>"}` |
| `DELETE` | `/api/keys/:sessionId` | Remove the key for a session. |

> Scoped (device) keys **cannot** call `/api/keys` — those endpoints require the global key or auth-disabled mode.

### Docker Environment Loading:

**Local Development** (`docker-compose.yml`):
```yaml
env_file:
  - .env  # Automatically loads all variables from .env file
```

**Portainer Deployment** (`portainer-stack.yml`):
```yaml
environment:
  - NODE_ENV=${NODE_ENV:-production}  # With fallback defaults
  - PORT=${PORT:-3000}
```

## 🏁 Quick Start with Docker Compose

The easiest way to start the server is using `docker-compose`.

1.  **Copy the environment file:**
    ```bash
    cp .env.example .env
    ```

2.  **Create the sessions and uploads folders:**
    ```bash
    mkdir -p sessions uploads
    ```

3.  **Start the server:**
    ```bash
    docker-compose up -d
    ```

Your server will be running on `http://localhost:3000`.

## 🚢 Deploy to Portainer

**📘 Quick Start**: See **[PORTAINER_QUICK_START.md](PORTAINER_QUICK_START.md)** for complete 3-step guide!

### ⚠️ VERY IMPORTANT: Which compose file to use

This repository has **two** Docker Compose files. They are not interchangeable:

| File | Use for | Mount strategy | Why |
|------|---------|----------------|-----|
| **`docker-compose.yml`** | Local development on your MacBook | **Bind mount** (`./sessions:/usr/src/app/sessions`) | Keeps session files (`creds.json`) in the project folder so they survive container recreation. |
| **`portainer-stack.yml`** | Production deployment via Portainer (VPS or local) | **Named volumes** (`wasap_sessions:/usr/src/app/sessions`) | Works reliably in Portainer with automatic volume management. |

**Do NOT redeploy your local MacBook stack through Portainer** unless you also migrate the session data into the named volume. If you do, Portainer will create a fresh empty volume, the existing `creds.json` will be missing, and your session will stay stuck at `connecting` with errors like:

```text
[TheSession] Message for 10123456789 queued. Reason: Connection not available.
```

### Quick Summary:

1. **Deploy Stack** in Portainer using Repository method
2. **Fix Permissions** on VPS: `./fix-portainer-volumes.sh`
3. **Restart Container** and you're done! ✅

### Detailed Instructions:

To deploy this server to your Portainer instance:

### Option 1: Using Repository (Recommended)
1. **In Portainer** (`portainer.test/`):
   - Go to **Stacks** → **Add Stack**
   - **Name:** `baileys-server-pro`
   - **Repository URL:** `https://github.com/mycermy/baileys-server-pro`
   - **Compose path:** `portainer-stack.yml`
   - **Environment variables:** (Set these in Portainer UI)
     - `NODE_ENV=production`
     - `PORT=3000`

2. **Deploy the stack** and access your server at the configured port.

### Option 2: Build and Deploy Manually
```bash
# Build and deploy
./deploy.sh your-registry.com v1.0.0

# Or build locally (uses docker-compose.yml with bind mounts)
docker build -t baileys-server-pro:latest .
docker-compose up -d
```

### Option 3: Local development (recommended for MacBook)
```bash
# Always use docker-compose.yml for local development, never portainer-stack.yml
cd /Users/zrm/Documents/GitHub/baileys-server-pro
docker-compose down
docker-compose up -d
```

## 🚀 Deployment Scripts

### `deploy.sh` - Full Redeployment
**Usage:** `./deploy.sh [registry] [tag] [branch]`

**Parameters:**
- `registry`: Docker registry URL (default: `localhost:5000`)
- `tag`: Image tag (default: `latest`)
- `branch`: Git branch to deploy from (default: `local-dev`)

**Examples:**
```bash
./deploy.sh                          # localhost:5000, latest, local-dev
./deploy.sh myregistry.com v1.0.0 main
./deploy.sh "" "" production         # production branch
```

### `update.sh` - Quick UI Updates
**Usage:** `./update.sh`

Updates HTML/CSS/JS files without rebuilding the Docker image.

## 🔄 Updating & Redeploying

### For Code Changes (rebuild required):
```bash
# Deploy from local-dev branch (default)
./deploy.sh

# Deploy from specific branch
./deploy.sh localhost:5000 latest main

# Deploy from production branch
./deploy.sh myregistry.com v1.0.0 production
```

### For HTML/CSS/JS Changes (quick update):
```bash
# Quick update without rebuilding
./update.sh
```

### For Portainer:
1. **Push changes** to your GitHub repository
2. **In Portainer** → Stacks → select your stack
3. **Click "Pull and redeploy"** to get latest changes

## 📁 File Structure & Volumes

- **`./sessions`** → `/usr/src/app/sessions` (persistent WhatsApp sessions)
- **`./uploads`** → `/usr/src/app/uploads` (uploaded files)
- **`./public`** → `/usr/src/app/public` (web interface - bind mounted for live updates)

## � Deploy to Portainer

**📘 Quick Start**: See **[PORTAINER_QUICK_START.md](PORTAINER_QUICK_START.md)** for complete guide!

### Quick Summary:

1. **Deploy Stack** in Portainer using Repository method
2. **Fix Permissions** on VPS: Run `./fix-portainer-volumes.sh`
3. **Restart Container** and you're done! ✅

### Detailed Instructions:

## �📚 API Documentation

The API has interactive **Swagger / OpenAPI** documentation.

Once the server is running, you can access the documentation at:
**[http://localhost:3000/api-docs](http://localhost:3000/api-docs)**

### 📖 Complete API Usage Examples

For comprehensive API usage examples with detailed request/response samples, see:
**[API_USAGE_EXAMPLES.md](API_USAGE_EXAMPLES.md)**

This file contains complete examples for all endpoints including cURL commands, request/response formats, error handling, and integration patterns.

### Examples with `curl`

Make sure to replace `{sessionId}`, `{number}` and your API Key.

**Start a Session:**

```bash
curl -X POST http://localhost:3000/api/sessions/start \
-H "Content-Type: application/json" \
-H "x-api-key: your_super_secret_key" \
-d '{
    "sessionId": "my-store",
    "webhook": "https://webhook.site/..."
}'
```

**Send a Text Message:**

```bash
curl -X POST http://localhost:3000/api/sessions/my-store/send-message \
-H "Content-Type: application/json" \
-H "x-api-key: your_super_secret_key" \
-d '{
    "number": "573001234567",
    "message": "Hello from the API! 🤖"
}'
```

## 💻 Webhooks

To receive messages, provide a URL in the `start` endpoint. You will receive a `POST` with the following format:

```json
{
    "sessionId": "my-store",
    "timestamp": "2025-09-09T22:30:00.000Z",
    "message": {
        "id": "ABCDEFG12345",
        "from": "573001234567@s.whatsapp.net",
        "text": "Hello! I'd like more information."
    }
}
```

## 💾 Data Persistence

The server saves credentials in the `/usr/src/app/sessions` folder inside the container. It is **crucial** to mount a volume at this path (`-v ./sessions:/usr/src/app/sessions`) to ensure your sessions are not lost.

### Session stuck at `connecting` after redeploy?

1. Check that the correct compose file was used (see [Which compose file to use](#which-compose-file-to-use) above).
2. Verify `creds.json` exists inside the container:
   ```bash
   docker exec baileys-server-pro ls -la /usr/src/app/sessions/ZRInvois/
   ```
3. If `creds.json` is missing, the container is using an empty volume. Restore it from a backup or re-scan the QR code.

### Session stuck at `needs_repair`?

A `needs_repair` status means WhatsApp **permanently** rejected the stored credentials
(statusCode 401/403/411, or 500 with error `Connection Failure`). Retrying — and
`GET /qr` — cannot help: the rejected creds make Baileys take the login path, so no QR is
ever emitted. `GET /qr` and the watchdog both deliberately refuse to restart such a session.

Recover it with one call:

```bash
curl -X POST http://127.0.0.1:3000/api/sessions/ZRInvois/repair -H "X-API-Key: $API_KEY"
# → { "success": true, "status": "connecting", "qr": "2@..." }
```

The rejected credential folder is archived to `sessions/<sessionId>.rejected-<timestamp>`
(never deleted) and `webhookUrl` is preserved. Scan the returned QR to re-link the device.

Two overlapping repair calls do not race: the second one is answered with
`{"success": false, "message": "A repair for this session is already in progress."}`
(HTTP 200) without touching the filesystem.

When SMTP alerting is configured (see `SMTP_*` / `EMAIL_NOTIFY_TO` above), a session parking
in `needs_repair` also sends an alert email — at most once per hour per session
(`WA_ALERT_DEDUPE_MS`). If it is not configured, only a warning is logged.

A disconnect with `Stream Errored (ack)` / statusCode 500 is **transient** and still reconnects
automatically — only the states above require re-pairing.

### Tests

The repo uses Node's **built-in** test runner (Node 22+, no extra dependency):

```bash
npm test
```

---

## 🔒 Reverse-Proxy + Tailscale-Only Access (OpenLiteSpeed)

The recommended production setup routes all external traffic through **OpenLiteSpeed** as a reverse proxy, with the container bound to `127.0.0.1:3000:3000` so it is never reachable directly from the internet. Access to OpenLiteSpeed itself is then restricted to your **Tailscale** network (e.g. by firewall rules or an OLS `Allow List` that whitelists only `100.64.0.0/10`).

### Layer overview

```
Client (Tailscale IP)  →  OpenLiteSpeed (port 443/80, TLS)
                        →  127.0.0.1:3000  (baileys-server-pro container)
```

### Environment variables

| Variable | Required | Description |
|---|---|---|
| `API_KEY` | Recommended | Global (unrestricted) shared secret. Set the same value in OLS's request header and in the container env. Every request to `/api/…` must include `X-API-Key: <value>`. Paths outside `/api/` (dashboard, `/health`, `/api-docs`) remain open — access is restricted at the network layer. Scoped per-session keys can be added at runtime via `/api/keys` — no restart required. |
| `CORS_ORIGINS` | Optional | Comma-separated list of browser origins allowed to call the API (e.g. your Laravel app origin). Server-to-server callers (no `Origin` header) are always allowed. |

> **Auth scope:** `API_KEY` (and registry keys) gate only paths under `/api/`. The dashboard (`/`), static assets, `/health`, and `/api-docs` are always reachable without a key — access to those is restricted at the network/Docker port-binding layer, not by HTTP auth. The Docker/Portainer healthcheck (`GET /health`) therefore continues to work with no key regardless.
>
> **`sessions/keys.json`** lives inside the `wasap_sessions` named volume and persists across container recreation. Include it in your volume backup/restore procedure alongside the session credential directories.

### Minimal `.env` for a Tailscale-restricted VPS

```bash
API_KEY=replace_with_a_long_random_secret
CORS_ORIGINS=https://your-laravel-app.example.com
```

### OpenLiteSpeed vhost snippet

In your OLS virtual host → **Context** or **Rewrite rules**, forward to the container and inject the key so your internal services don't need it:

```
# Example using OLS Context → Proxy
# URI: /
# Address: 127.0.0.1:3000
# Request Header: X-API-Key replace_with_a_long_random_secret
```
