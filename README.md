# ForgetForest Dedicated Server

Self-hosted multiplayer server for **ForgetForest v2.5.0**.  
Supports Windows and Linux (x64 / ARM64). Default port: **25210**.

> ⚠️ This repository contains the **server only**.  
> Game client is available on [GameJolt](https://gamejolt.com/games/forest-of-oblivion/1086108).  
> Mod Hub: <https://forgetforest.base44.app>

## Quick Start

### Windows
1. Download and extract `forgetforest-server-v1.0.0-windows.zip` from [Releases](../../releases)
2. Run `ForgetForestServer.exe`
3. `server-config.json` is auto-generated on first launch

### Linux (x64 / ARM64)
1. Download and extract the appropriate zip from [Releases](../../releases)
2. Grant execute permission and start:
   ```bash
   chmod +x ForgetForestServer
   ./ForgetForestServer
   ```

## Configuration (`server-config.json`)

| Key | Default | Description |
|-----|---------|-------------|
| `port` | `25210` | Listening port. Restart required after change |
| `maxConnectionsPerIp` | `8` | Max connections per IP address |
| `sharedAssetsEnabled` | `true` | Enable shared GLB asset distribution |
| `requiredClientMods` | `[]` | Required mods (string or `{name, version}`) |

### Port Troubleshooting
- **EACCES error**:
  - Windows: Another process is using the port. Check with `netstat -ano | findstr :25210`
  - Linux/macOS: Ports below 1024 require root privileges
- Override via CLI: `./ForgetForestServer --port 25220`

## Shared GLB Assets

Large `.glb` models are chunked and distributed to all connected clients automatically.

- Max file size: 8 MB
- Max concurrent assets: 16
- Chunk size: 2400 bytes
- Rate limit: 30 chunks/sec per user
- Assets persist in `shared-assets/` across server restarts
- Corrupt or hash-mismatched files are rejected automatically

Disable via `sharedAssetsEnabled: false` in config.

## Multiplayer Rules

- **Required mods** are enforced server-side only (`requiredClientMods`). Clients cannot override.
- Missing/wrong mod version → disconnected with code `4010`.
- **Shared inventory** is authoritative on server. Pickup reports always add +1; client count is ignored.
- No pause during multiplayer. Death shows respawn button (HP 100, spawn position).
- Chat rate limit: 1 message / 1.2s. State sync: 20/sec.
- Invalid packets are dropped. 5 consecutive bad packets → disconnect.

## Health Check

```bash
curl http://localhost:25210/health   # {"ok":true}
curl http://localhost:25210/info     # Server info JSON
```

WebSocket endpoint accepts `hello` → responds with `welcome` containing `you.id`.

## Notes

- Alpine Linux (musl) is **not supported** (Node SEA limitation).
- Passwords and room codes are intentionally omitted by design.
- Client packets cannot execute console commands or trigger server mod hooks.

## License

MIT
