# Forget Forest Dedicated Server

A small self-hosted server for Forget Forest. Players join with an
address and a port:

```
/connect 127.0.0.1:25210
/connect forest.example.com:25210
```

## Run

Windows: double-click `ForgetForestServer.exe`.

Linux / macOS: run the same-named file with no `.exe`:

```bash
./ForgetForestServer
```

If Linux says `Permission denied`, make it runnable once:

```bash
chmod +x ForgetForestServer
```

The file is a single executable. It needs no Node.js and no install.

On the **first run only** the server writes `server-config.json` next to
the exe. It asks for a port and a message of the day. Later runs read
that file and do not ask again.
Delete the file to start over.

`server-config.json`:

```json
{
  "motd": "Welcome to Forget Forest.",
  "maxPlayers": 32,
  "port": 25210
}
```

Stop the server with the `stop` command or Ctrl+C.

Console commands: `status`, `say <text>`, `kick <id> [reason]`, `mods`,
`reload`, `assets`, `stop`.

## If the server does not start

- `port <n> is blocked` or `permission denied`:
  Another program is using that port, or the system blocks it.
  On Linux/macOS, ports below 1024 need administrator rights.
  Pick a port of 1024 or higher, or start with `sudo`.
  Close that program, or change `port` in `server-config.json`
  to a different number, then start again.
- `Port <n> is already in use`:
  Type a different port number when asked.

## Server mods

Put a folder in `mods/` next to the executable:

```
mods/my-mod/mod.json
mods/my-mod/index.js
```

Server mods run only on the server. Players do not install them.
**Install only mods you trust.** A server mod runs with access to
this server folder.

## Security notes (self-hosted)

Opening a port on your router exposes this server to the internet. Read
this before you do it:

- The server has **no password and no user accounts**.
  Anyone who knows the address can join, chat, and move a ghost figure.
  Treat the address like a room key: share it only with people you trust.
- The console prints player IPs. Do not share console screenshots.

## Required client mods

Some client mods (stage mods, mods with custom models or textures) only
work if every player has the mod installed. For those rooms, tell the
server which client mods are required. A player whose game does not have
a required mod (or has the wrong version) is rejected at join with
`missing mods: <name>`. Nothing is downloaded
from the server; players install the mod themselves.

Only the server decides which client mods are required. A client can
never widen the list by claiming its own mods are required.

In `server-config.json`, add `requiredClientMods`. Use a string
for any version, or `{ "name": ..., "version": ... }` to pin a
version. A player with the wrong version is also rejected.

Shared `.glb` assets (see below) are the exception: the server keeps
the chunks and hands them to anyone who asks, so a model can be seen
by everyone without everyone installing the same file first.

Example `server-config.json`:

```json
{
  "motd": "Welcome to Forget Forest.",
  "maxPlayers": 32,
  "port": 25210,
  "requiredClientMods": ["stage23-mod", { "name": "camera-scene", "version": "1.1.1" }]
}
```

## Shared `.glb` assets

Large `.glb` files are sent as small chunks. The server stores the
verified chunks and hands them to anyone who asks.

- `/shareglb <path/to/file.glb>` in game shares a model.
- When a player joins later, they get the models the server already has.
- Shared models are saved in the `shared-assets` folder next to the
  server. Restarting the server does not remove them.
- Duplicate chunks are ignored. A bad file is rejected. The same id
  with different content is never replaced.

Settings in `server-config.json` (defaults shown):

```json
{
  "sharedAssetsEnabled": true,
  "sharedAssetMaxBytes": 8388608,
  "sharedAssetSlots": 16
}
```

Set `sharedAssetsEnabled` to `false` to turn sharing off. The console
command `assets` lists what is currently shared. There is no password
on a server: anyone who can join can share a model within these
limits, so only open the port to people you trust.

## Shared inventory

Picking up a key or diary in multiplayer adds **one** item to the
single server-side list and shows it to everyone at once. Other
players see the count go up immediately, and later joiners get the
current list.

## LAN and internet

The server listens on `0.0.0.0`, so other computers on your network can join
with your LAN address. For internet play, forward the port on your router and
share your public IP or domain.

## Giving the server to other people

The executable is ready to publish: it needs no Node.js and no install.
Each person who runs it gets their own `server-config.json` on the first
run. Keep these points in mind before you host it on the open internet:

- There is no password. Anyone who knows the address can join.
- The server prints player IPs in its console. Keep that console to yourself.
- Do not load server mods you did not read.
