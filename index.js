#!/usr/bin/env node
"use strict";

/*
 * Forget Forest Dedicated Server
 *
 * A standalone, self-hosted server for the game. It is independent from the
 * game client: it runs on Node.js (or as the built exe) and speaks a small
 * JSON protocol over WebSocket.
 *
 * Layout next to the exe / server folder:
 *   mods/<mod-id>/mod.json      server-side mods (clients do not need them)
 *   mods/<mod-id>/index.js
 *   server-config.json          motd and limits (created on first run)
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const readline = require("readline");

const { attachWebSocketServer } = require("./ws");

const SERVER_NAME = "Forget Forest Dedicated Server";
const SERVER_VERSION = "1.0.0";
const PROTOCOL_VERSION = 1;

const DEFAULTS = {
    port: 25210,
    host: "0.0.0.0",
    maxPlayers: 32,
    motd: "Welcome to Forget Forest.",
    maxMessageBytes: 4096,
    chatCooldownMs: 1200,
    statePerSecond: 20,
    idleTimeoutMs: 45000,
    maxConnectionsPerIp: 8,
    requiredClientMods: [],
    sharedAssetsEnabled: true,
    sharedAssetMaxBytes: 8388608,
    sharedAssetSlots: 16,
    sharedAssetChunkBytes: 2400,
    sharedAssetRatePerSecond: 30,
    sharedAssetCooldownMs: 3000
};

function baseDirectory(){
    try{
        const sea = process.getBuiltinModule && process.getBuiltinModule("node:sea");
        if(sea && sea.isSea && sea.isSea()) return path.dirname(process.execPath);
    }
    catch(error){
        // Not running as a single executable.
    }

    return __dirname;
}

const BASE_DIR = baseDirectory();
const MOD_DIR = path.join(BASE_DIR, "mods");
const CONFIG_FILE = path.join(BASE_DIR, "server-config.json");
const SHARED_ASSETS_DIR = path.join(BASE_DIR, "shared-assets");

// ------------------------------------------------------------------
// Small helpers
// ------------------------------------------------------------------

function log(message){
    console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`);
}

function cleanText(value, max){
    return String(value == null ? "" : value)
        .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max);
}

function toNumber(value, fallback, min, max){
    const number = Number(value);
    if(!Number.isFinite(number)) return fallback;
    if(number < min || number > max) return fallback;
    return number;
}

// Client packets must carry real numbers. "123" or true must not pass as 123.
function toStrictNumber(value, fallback, min, max){
    if(typeof value !== "number" || !Number.isFinite(value)) return fallback;
    if(value < min || value > max) return fallback;
    return value;
}

function cleanItemId(value){
    const id = cleanText(value, 32);
    return /^[A-Za-z0-9_-]+$/.test(id) ? id : "";
}

// One shared inventory. The server is the only source of truth.
let sharedItems = [];

function localAddresses(){
    const list = [];

    for(const entries of Object.values(os.networkInterfaces())){
        for(const entry of entries || []){
            if(!entry || entry.internal) continue;
            if(entry.family !== "IPv4") continue;
            list.push(entry.address);
        }
    }

    return list;
}

// ------------------------------------------------------------------
// Server settings
// ------------------------------------------------------------------

function loadConfig(){
    const config = { ...DEFAULTS };

    if(fs.existsSync(CONFIG_FILE)){
        try{
            const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));

            if(typeof saved.motd === "string") config.motd = cleanText(saved.motd, 120);
            if(Number.isInteger(saved.maxPlayers)) config.maxPlayers = Math.min(128, Math.max(1, saved.maxPlayers));
            if(Number.isInteger(saved.port) && saved.port >= 1 && saved.port <= 65535) config.port = saved.port;
            if(Number.isInteger(saved.maxConnectionsPerIp)) config.maxConnectionsPerIp = Math.min(64, Math.max(1, saved.maxConnectionsPerIp));
            if(typeof saved.sharedAssetsEnabled === "boolean") config.sharedAssetsEnabled = saved.sharedAssetsEnabled;
            if(Number.isInteger(saved.sharedAssetMaxBytes)) config.sharedAssetMaxBytes = Math.min(33554432, Math.max(0, saved.sharedAssetMaxBytes));
            if(Number.isInteger(saved.sharedAssetSlots)) config.sharedAssetSlots = Math.min(64, Math.max(0, saved.sharedAssetSlots));
            if(Number.isInteger(saved.sharedAssetChunkBytes)) config.sharedAssetChunkBytes = Math.min(3000, Math.max(256, saved.sharedAssetChunkBytes));
            if(Number.isInteger(saved.sharedAssetRatePerSecond)) config.sharedAssetRatePerSecond = Math.min(120, Math.max(1, saved.sharedAssetRatePerSecond));
            if(Number.isInteger(saved.sharedAssetCooldownMs)) config.sharedAssetCooldownMs = Math.min(60000, Math.max(0, saved.sharedAssetCooldownMs));
            if(Array.isArray(saved.requiredClientMods)){
                config.requiredClientMods = saved.requiredClientMods
                    .map((entry) => {
                        if(typeof entry === "string") return { name: entry, version: "" };
                        if(entry && typeof entry === "object" && entry.name) return { name: String(entry.name), version: entry.version ? String(entry.version) : "" };
                        return null;
                    })
                    .filter((entry) => entry && entry.name)
                    .slice(0, 32);
            }
        }
        catch(error){
            log(`config: ${CONFIG_FILE} is not valid JSON, using defaults`);
        }
    }

    return config;
}

function saveConfig(config){
    const data = {
        motd: config.motd,
        maxPlayers: config.maxPlayers,
        port: config.port,
        maxConnectionsPerIp: config.maxConnectionsPerIp,
        requiredClientMods: requiredModsList(),
        sharedAssetsEnabled: config.sharedAssetsEnabled !== false,
        sharedAssetMaxBytes: sharedAssetMaxBytes(),
        sharedAssetSlots: sharedAssetSlots(),
        sharedAssetChunkBytes: sharedAssetChunkBytes(),
        sharedAssetRatePerSecond: sharedAssetRatePerSecond(),
        sharedAssetCooldownMs: sharedAssetCooldownMs()
    };

    try{
        fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    }
    catch(error){
        log(`config: cannot write ${CONFIG_FILE} (${error.message})`);
    }
}

// ------------------------------------------------------------------
// Players
// ------------------------------------------------------------------

const players = new Map();
let playerSeq = 0;

function publicPlayer(player){
    return {
        id: player.id,
        name: player.name,
        x: player.x,
        y: player.y,
        z: player.z,
        yaw: player.yaw
    };
}

function playerList(){
    return Array.from(players.values()).map(publicPlayer);
}

function send(player, message){
    if(!player || !player.client) return false;
    return player.client.sendJSON(message);
}

function broadcast(message, exceptId){
    let sent = 0;

    for(const player of players.values()){
        if(player.id === exceptId) continue;
        if(send(player, message)) sent++;
    }

    return sent;
}

function systemMessage(text){
    const line = cleanText(text, 200);
    if(!line) return 0;
    return broadcast({ type: "system", text: line });
}

// ------------------------------------------------------------------
// Server mods
// ------------------------------------------------------------------

const mods = [];
const modHooks = new Map();

function hook(event, handler){
    if(typeof handler !== "function") return;

    if(!modHooks.has(event)) modHooks.set(event, []);
    modHooks.get(event).push(handler);
}

function runHooks(event, context){
    const handlers = modHooks.get(event);

    if(!handlers || handlers.length === 0) return context;

    let current = context;

    for(const handler of handlers){
        try{
            const result = handler(current);

            if(result === false) return false;
            if(result && typeof result === "object") current = { ...current, ...result };
        }
        catch(error){
            log(`mod error in ${event}: ${error && error.message ? error.message : error}`);
        }
    }

    return current;
}

function scopedRequire(id){
    const name = String(id).replace(/^node:/, "");

    if(name === "path" || name === "crypto" || name === "os" || name === "url") return require(name);

    if(name === "fs" || name === "fs/promises"){
        // Mods only see the server folder, not the rest of the disk.
        const inside = (target) => {
            const base = path.resolve(BASE_DIR);
            const resolved = path.resolve(base, String(target == null ? "" : target));

            if(resolved !== base && !resolved.startsWith(base + path.sep)) return null;

            return resolved;
        };

        return {
            existsSync: (target) => {
                const file = inside(target);
                return !!file && fs.existsSync(file);
            },
            readFileSync: (target, encoding) => {
                const file = inside(target);
                if(!file) throw new Error("path outside server folder");
                return fs.readFileSync(file, encoding || "utf8");
            },
            writeFileSync: (target, data) => {
                const file = inside(target);
                if(!file) throw new Error("path outside server folder");
                fs.writeFileSync(file, data);
            },
            appendFileSync: (target, data) => {
                const file = inside(target);
                if(!file) throw new Error("path outside server folder");
                fs.appendFileSync(file, data);
            },
            readdirSync: (target) => {
                const file = inside(target || ".");
                if(!file) throw new Error("path outside server folder");
                return fs.readdirSync(file);
            },
            mkdirSync: (target, options) => {
                const file = inside(target);
                if(!file) throw new Error("path outside server folder");
                fs.mkdirSync(file, options);
            },
            statSync: (target) => {
                const file = inside(target);
                if(!file) throw new Error("path outside server folder");
                return fs.statSync(file);
            },
            unlinkSync: (target) => {
                const file = inside(target);
                if(!file) throw new Error("path outside server folder");
                fs.unlinkSync(file);
            }
        };
    }

    throw new Error(`module not allowed in server mods: ${id}`);
}

function loadModModule(filePath){
    const code = fs.readFileSync(filePath, "utf8");
    const module = { exports: {} };
    const dir = path.dirname(filePath);

    const localRequire = (id) => {
        if(!id.startsWith(".")) return scopedRequire(id);

        const target = path.resolve(dir, id);

        for(const candidate of [target, `${target}.js`, `${target}.json`]){
            if(!fs.existsSync(candidate)) continue;
            if(candidate.endsWith(".json")) return JSON.parse(fs.readFileSync(candidate, "utf8"));
            return loadModModule(candidate);
        }

        throw new Error(`module not found: ${id}`);
    };

    const fn = new Function("module", "exports", "require", "__dirname", code);
    fn(module, module.exports, localRequire, dir);

    return module.exports;
}

function loadMods(text){
    mods.length = 0;
    modHooks.clear();

    if(!fs.existsSync(MOD_DIR)) return;

    let entries = [];

    try{
        entries = fs.readdirSync(MOD_DIR, { withFileTypes: true });
    }
    catch(error){
        log(`mods: cannot read ${MOD_DIR} (${error.message})`);
        return;
    }

    for(const entry of entries){
        if(!entry.isDirectory()) continue;

        const dir = path.join(MOD_DIR, entry.name);
        const manifestPath = path.join(dir, "mod.json");

        if(!fs.existsSync(manifestPath)) continue;

        let manifest = null;

        try{
            manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        }
        catch(error){
            log(`mods: bad mod.json in ${entry.name}, skipped`);
            continue;
        }

        if(manifest && manifest.enabled === false) continue;

        const mainFile = path.join(dir, String(manifest.main || "index.js"));

        if(!fs.existsSync(mainFile)){
            log(`mods: ${entry.name} has no ${manifest.main || "index.js"}, skipped`);
            continue;
        }

        const id = cleanText(manifest.name || entry.name, 40).replace(/[^\w.-]/g, "-") || entry.name;

        const configPath = path.join(dir, "config.json");
        let modConfig = {};

        try{
            if(fs.existsSync(configPath)) modConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
        }
        catch(error){
            modConfig = {};
        }

        const api = {
            id,
            name: cleanText(manifest.displayName || manifest.name || id, 60),
            version: cleanText(manifest.version || "1.0.0", 20),
            log: {
                info: (message) => log(`[${id}] ${cleanText(message, 400)}`),
                warn: (message) => log(`[${id}] warn: ${cleanText(message, 400)}`),
                error: (message) => log(`[${id}] error: ${cleanText(message, 400)}`)
            },
            server: {
                name: SERVER_NAME,
                version: SERVER_VERSION,
                port: state.config.port,
                motd: "",
                maxPlayers: DEFAULTS.maxPlayers,
                players: playerList
            },
            on: (event, handler) => hook(event, (context) => handler(context, api)),
            players: playerList,
            player: (playerId) => {
                const found = players.get(String(playerId || ""));
                return found ? publicPlayer(found) : null;
            },
            broadcast: (message) => {
                if(!message || typeof message !== "object") return 0;

                const text = cleanText(message.text, 300);

                if(!text) return 0;

                return broadcast({ type: "system", from: id, text });
            },
            system: (text) => systemMessage(text),
            setMotd: (text) => {
                state.config.motd = cleanText(text, 120);
                saveConfig(state.config);
            },
            items: () => sharedItems.map((item) => ({ ...item })),
            itemCount: (itemId) => {
                const item = sharedItems.find((entry) => entry.id === cleanItemId(itemId));
                return item ? item.count : 0;
            },
            giveItem: (itemId, count) => giveSharedItem("", itemId, count),
            requiredClientMods: () => requiredModsList(),
            requireClientMod: (name, version) => setRequiredMod(name, version),
            sharedAssetsEnabled: () => sharedAssetsEnabled(),
            sharedAsset: (id) => sharedAssetInfo(id),
            sharedAssets: () => sharedAssetCatalog(),
            shareAssetFromFile: (id, file) => shareAssetFromFile(id, file),
            kick: (playerId, reason) => {
                const found = players.get(String(playerId || ""));
                if(!found) return false;
                found.client.close(4001, cleanText(reason || "kicked", 80));
                return true;
            },
            config: modConfig,
            saveConfig: () => {
                try{
                    fs.writeFileSync(configPath, `${JSON.stringify(modConfig, null, 2)}\n`, "utf8");
                }
                catch(error){
                    log(`[${id}] cannot save config`);
                }
            }
        };

        try{
            const loaded = loadModModule(mainFile);
            const setup = typeof loaded === "function" ? loaded : (loaded && loaded.default);

            if(typeof setup !== "function"){
                log(`mods: ${id} does not export a function, skipped`);
                continue;
            }

            setup(api);
            mods.push({ id, version: api.version, name: api.name });
            log(`mod loaded: ${api.name} v${api.version}`);
        }
        catch(error){
            log(`mods: ${id} failed to load (${error && error.message ? error.message : error})`);
        }
    }

    if(text){
        for(const player of players.values()) sendServerInfo(player);
    }
}

// ------------------------------------------------------------------
// Protocol
// ------------------------------------------------------------------

const state = {
    config: { ...DEFAULTS },
    startedAt: Date.now(),
    connections: 0
};

function serverInfo(type = "welcome"){
    return {
        type,
        server: SERVER_NAME,
        version: SERVER_VERSION,
        protocol: PROTOCOL_VERSION,
        motd: state.config.motd,
        maxPlayers: state.config.maxPlayers,
        players: playerList(),
        requiredMods: requiredModsList(),
        mods: mods.map((mod) => ({ id: mod.id, name: mod.name, version: mod.version }))
    };
}

function sendServerInfo(player){
    send(player, serverInfo("info"));
}

const connectionsByIp = new Map();

function acceptConnection(client){
    const ip = client.remoteAddress || "";

    const ipCount = connectionsByIp.get(ip) || 0;

    if(ip && ipCount >= state.config.maxConnectionsPerIp){
        client.sendJSON({ type: "error", reason: "too many connections from this address" });
        client.close(4008, "too many connections");
        return;
    }

    if(ip) connectionsByIp.set(ip, ipCount + 1);

    if(players.size >= state.config.maxPlayers){
        if(ip){
            const left = Math.max(0, (connectionsByIp.get(ip) || 1) - 1);
            if(left) connectionsByIp.set(ip, left); else connectionsByIp.delete(ip);
        }
        client.sendJSON({ type: "error", reason: "server full" });
        client.close(4002, "server full");
        return;
    }

    const player = {
        id: "",
        name: "",
        client,
        seenAt: Date.now(),
        lastChatAt: 0,
        messageWindowAt: Date.now(),
        messageCount: 0,
        packetWindowAt: Date.now(),
        packetCount: 0,
        badPacketCount: 0,
        ready: false,
        assetWindowAt: Date.now(),
        assetCount: 0,
        assetLastAt: 0,
        assetUploadId: "",
        x: 0,
        y: 0,
        z: 0,
        yaw: 0
    };

    state.connections++;

    client.on("text", (text) => {
        try{
            handleMessage(player, text);
        }
        catch(error){
            // One bad packet must never stop the server.
            player.badPacketCount = (player.badPacketCount || 0) + 1;
            log(`bad packet dropped from ${player.name || ip}: ${error && error.message ? error.message : error}`);
            if(player.badPacketCount >= 5) client.close(4009, "too many invalid packets");
        }
    });

    client.on("close", () => {
        if(ip){
            const left = Math.max(0, (connectionsByIp.get(ip) || 1) - 1);
            if(left) connectionsByIp.set(ip, left); else connectionsByIp.delete(ip);
        }

        if(!player.ready) return;

        players.delete(player.id);
        log(`${player.name} (${player.id}) left. ${players.size} online`);
        broadcast({ type: "leave", id: player.id });
        runHooks("leave", { player: publicPlayer(player) });
    });

    // The client must identify itself first.
    setTimeout(() => {
        if(player.ready || client.closed) return;
        client.sendJSON({ type: "error", reason: "hello timeout" });
        client.close(4003, "hello timeout");
    }, 10000);

    client.sendJSON(serverInfo("info"));
}

function handleMessage(player, raw){
    if(typeof raw !== "string" || raw.length === 0) return;

    let message = null;

    try{
        message = JSON.parse(raw);
    }
    catch(error){
        send(player, { type: "error", reason: "invalid json" });
        return;
    }

    if(!message || typeof message !== "object" || Array.isArray(message)) return;

    // Whole-packet rate limit (chat/state already have their own limits).
    const now = Date.now();

    if(now - player.packetWindowAt > 1000){
        player.packetWindowAt = now;
        player.packetCount = 0;
    }

    player.packetCount++;
    player.seenAt = now;

    if(player.packetCount > 60) {
        // assetChunk は塊そのもの。60/秒の全体枠で止めない（asset側の枠で数える）。
        if(String(message.type || "") !== "assetChunk") return;
    }

    const type = String(message.type || "");

    if(type === "ping"){
        send(player, { type: "pong", time: Date.now() });
        return;
    }

    if(!player.ready){
        if(type !== "hello") return;
        handleHello(player, message);
        return;
    }

    if(type === "chat") return handleChat(player, message);
    if(type === "state") return handleState(player, message);
    if(type === "item") return handleItem(player, message);
    if(type === "inventory") return handleInventoryRequest(player);
    if(type === "assetList") return handleAssetList(player, message);
    if(type === "assetBegin") return handleAssetBegin(player, message);
    if(type === "assetChunk") return handleAssetChunk(player, message);
    if(type === "assetAbort") return handleAssetAbort(player, message);
    if(type === "assetWant") return handleAssetWant(player, message);
    // Unknown packet types are dropped. Client packets never run console
    // commands or server-mod hooks by themselves.
}

function handleHello(player, message){
    const name = cleanText(message.name, 24) || `Player-${state.connections}`;

    if(players.has(player.id)){
        send(player, { type: "error", reason: "already joined" });
        return;
    }

    const clientMods = cleanClientMods(message.mods);
    const missing = missingRequiredMods(clientMods);

    if(missing.length){
        send(player, { type: "error", reason: `missing mods: ${missing.join(", ")}` });
        player.client.close(4010, "missing mods");
        return;
    }

    player.mods = clientMods.map((entry) => entry.name);

    player.id = `P${++playerSeq}`;
    player.name = name;
    player.ready = true;
    player.seenAt = Date.now();

    players.set(player.id, player);

    send(player, {
        ...serverInfo(),
        you: publicPlayer(player),
        items: sharedInventorySnapshot(),
        assets: sharedAssetCatalog(),
        assetMaxBytes: sharedAssetMaxBytes(),
        assetChunkBytes: sharedAssetChunkBytes(),
        sharedAssetsEnabled: sharedAssetsEnabled()
    });

    broadcast({
        type: "join",
        player: publicPlayer(player)
    }, player.id);

    log(`${player.name} (${player.id}) joined from ${player.client.remoteAddress}. ${players.size} online`);

    const context = runHooks("join", { player: publicPlayer(player) });

    if(context && context.welcome){
        send(player, { type: "system", text: cleanText(context.welcome, 200) });
    }
}

function handleChat(player, message){
    const now = Date.now();

    if(now - player.lastChatAt < state.config.chatCooldownMs){
        return;
    }

    const text = cleanText(message.text, 200);

    if(!text) return;

    player.lastChatAt = now;

    const context = runHooks("chat", { player: publicPlayer(player), text });

    if(context === false) return;

    const finalText = cleanText(context && context.text ? context.text : text, 200);

    if(!finalText) return;

    broadcast({
        type: "chat",
        id: player.id,
        name: player.name,
        text: finalText
    });
}

function handleState(player, message){
    const now = Date.now();

    if(now - player.messageWindowAt > 1000){
        player.messageWindowAt = now;
        player.messageCount = 0;
    }

    player.messageCount++;

    if(player.messageCount > state.config.statePerSecond * 2){
        return;
    }

    const next = {
        x: toStrictNumber(message.x, player.x, -1000, 1000),
        y: toStrictNumber(message.y, player.y, -1000, 1000),
        z: toStrictNumber(message.z, player.z, -1000, 1000),
        yaw: toStrictNumber(message.yaw, player.yaw, -Math.PI * 4, Math.PI * 4)
    };

    player.x = next.x;
    player.y = next.y;
    player.z = next.z;
    player.yaw = next.yaw;
    player.seenAt = now;

    const context = runHooks("state", { player: publicPlayer(player), state: next });

    if(context === false) return;

    const finalState = context && context.state ? context.state : next;

    broadcast({
        type: "state",
        id: player.id,
        x: toStrictNumber(finalState.x, player.x, -1000, 1000),
        y: toStrictNumber(finalState.y, player.y, -1000, 1000),
        z: toStrictNumber(finalState.z, player.z, -1000, 1000),
        yaw: toStrictNumber(finalState.yaw, player.yaw, -Math.PI * 4, Math.PI * 4)
    }, player.id);
}

// ------------------------------------------------------------------
// Shared inventory (server-authoritative)
// ------------------------------------------------------------------
//
// One pickup = one shared item for everybody. The server keeps the only
// list. Clients only ask to take an item; the server counts it once and
// broadcasts the new list. Later joiners receive the current list.

const SHARED_ITEM_LIMIT = 64;
const SHARED_ITEM_MAX_COUNT = 999;

function sharedInventorySnapshot(){
    return sharedItems.map((item) => ({ id: item.id, kind: item.kind, count: item.count, by: item.by }));
}

function broadcastSharedInventory(byPlayerId){
    broadcast({ type: "inventory", items: sharedInventorySnapshot(), by: byPlayerId || "" });
}

function giveSharedItem(fromPlayerId, rawId, rawCount){
    const id = cleanItemId(rawId);
    const kind = id === "key" || id === "diary" ? "quest" : "item";
    const count = Math.floor(toStrictNumber(rawCount, 1, 1, SHARED_ITEM_MAX_COUNT));

    if(!id) return null;
    if(sharedItems.length >= SHARED_ITEM_LIMIT && !sharedItems.some((item) => item.id === id)) return null;

    let item = sharedItems.find((entry) => entry.id === id);

    if(!item){
        item = { id, kind, count: 0, by: fromPlayerId || "" };
        sharedItems.push(item);
    }

    item.count = Math.min(SHARED_ITEM_MAX_COUNT, item.count + count);
    if(fromPlayerId) item.by = fromPlayerId;
    return item;
}

function handleItem(player, message){
    // A client may only report a pickup. It can never set the shared list.
    // The count is always +1, so a forged count cannot inflate the total.
    const id = cleanItemId(message.item);

    if(!id) return;

    const item = giveSharedItem(player.id, id, 1);

    if(!item) return;

    const context = runHooks("item", { player: publicPlayer(player), item: { ...item }, items: sharedInventorySnapshot() });

    if(context === false) return;

    if(context && context.item && typeof context.item === "object"){
        const wanted = cleanItemId(context.item.id);

        if(wanted === item.id){
            item.count = Math.floor(toStrictNumber(context.item.count, item.count, 1, SHARED_ITEM_MAX_COUNT));
        }
    }

    broadcastSharedInventory(player.id);

    send(player, {
        type: "inventory",
        items: sharedInventorySnapshot(),
        by: player.id,
        you: publicPlayer(player)
    });
}

function handleInventoryRequest(player){
    send(player, {
        type: "inventory",
        items: sharedInventorySnapshot(),
        you: publicPlayer(player)
    });
}

// ------------------------------------------------------------------
// Shared assets (大きいGLBを全員で見るための分割配布)
// ------------------------------------------------------------------
//
// 1メッセージ上限(既定4096)では大きな .glb を1回で送れないため、
// 小さい塊(chunk)に分けて送る。サーバーは受け取った塊を保存し、
// 欲しい人を確かめてから、そのまま配る。ブロックは4つだけ:
//   assetBegin -> assetChunk x N -> (自動で assetReady を全員へ)
//   assetWant  -> サーバーが保存した塊をその人へ assetChunk で送る
// サーバーは「順番・個数・合計・ハッシュ」を全部確かめてから配る。
// 壊れた塊は捨てる。同じ塊を2回送っても数が増えることはない。

function sharedAssetsEnabled() {
    return state.config.sharedAssetsEnabled !== false;
}

function sharedAssetMaxBytes() {
    const value = Math.floor(toStrictNumber(state.config.sharedAssetMaxBytes, DEFAULTS.sharedAssetMaxBytes, 0, 33554432));
    return Math.min(33554432, Math.max(0, value));
}

function sharedAssetSlots() {
    const value = Math.floor(toStrictNumber(state.config.sharedAssetSlots, DEFAULTS.sharedAssetSlots, 0, 64));
    return Math.min(64, Math.max(0, value));
}

function sharedAssetChunkBytes() {
    const value = Math.floor(toStrictNumber(state.config.sharedAssetChunkBytes, DEFAULTS.sharedAssetChunkBytes, 256, 3000));
    return Math.min(3000, Math.max(256, value));
}

function sharedAssetRatePerSecond() {
    const value = Math.floor(toStrictNumber(state.config.sharedAssetRatePerSecond, DEFAULTS.sharedAssetRatePerSecond, 1, 120));
    return Math.min(120, Math.max(1, value));
}

function sharedAssetCooldownMs() {
    const value = Math.floor(toStrictNumber(state.config.sharedAssetCooldownMs, DEFAULTS.sharedAssetCooldownMs, 0, 60000));
    return Math.min(60000, Math.max(0, value));
}

function sharedAssetFile(id){
    return path.join(SHARED_ASSETS_DIR, cleanAssetId(id) + ".glb");
}

function sharedAssetMetaFile(id){
    return path.join(SHARED_ASSETS_DIR, cleanAssetId(id) + ".json");
}

function saveSharedAssetToDisk(asset){
    try{
        fs.mkdirSync(SHARED_ASSETS_DIR, { recursive: true });
        fs.writeFileSync(sharedAssetFile(asset.id), Buffer.concat(asset.chunks));
        fs.writeFileSync(sharedAssetMetaFile(asset.id), JSON.stringify({
            id: asset.id,
            size: asset.size,
            sha256: asset.sha256,
            ownerId: asset.ownerId || "",
            acceptedAt: asset.acceptedAt || 0
        }, null, 2) + "\n", "utf8");
        return true;
    }
    catch(error){
        log(`shared asset save failed: ${asset.id} (${error.message})`);
        return false;
    }
}

function loadSharedAssetFromDisk(id){
    try{
        const meta = JSON.parse(fs.readFileSync(sharedAssetMetaFile(id), "utf8"));
        const data = fs.readFileSync(sharedAssetFile(id));
        if(!data.length || data.length !== meta.size) return null;
        const hash = cryptoMod.createHash("sha256").update(data).digest("hex");
        if(hash !== meta.sha256) return null;
        return {
            id: meta.id,
            size: meta.size,
            sha256: meta.sha256,
            ownerId: meta.ownerId || "",
            acceptedAt: meta.acceptedAt || 0,
            data
        };
    }
    catch(error){
        return null;
    }
}

function loadSharedAssetsFromDisk(){
    if(!sharedAssetsEnabled()) return 0;
    try{
        fs.mkdirSync(SHARED_ASSETS_DIR, { recursive: true });
        let loaded = 0;
        for(const entry of fs.readdirSync(SHARED_ASSETS_DIR)){
            if(!/\.json$/i.test(entry)) continue;
            const id = cleanAssetId(entry.replace(/\.json$/i, ""));
            if(!id || sharedAssets.has(id)) continue;
            if(sharedAssets.size >= sharedAssetSlots()) break;
            const saved = loadSharedAssetFromDisk(id);
            if(!saved) continue;
            const step = sharedAssetChunkBytes();
            const chunks = [];
            for(let i = 0; i < saved.data.length; i += step) chunks.push(Buffer.from(saved.data.subarray(i, i + step)));
            sharedAssets.set(saved.id, {
                id: saved.id,
                size: saved.size,
                sha256: saved.sha256,
                chunks,
                ownerId: saved.ownerId,
                acceptedAt: saved.acceptedAt
            });
            loaded++;
        }
        return loaded;
    }
    catch(error){
        log(`shared assets load failed: ${error.message}`);
        return 0;
    }
}

const cryptoMod = require("crypto");
const sharedAssets = new Map();
const sharedUploads = new Map();

function cleanAssetId(value) {
    const id = cleanText(value, 64);
    return /^[A-Za-z0-9_.-]+$/.test(id) ? id : "";
}

function cleanUploadId(value) {
    const id = cleanText(value, 64);
    return /^[A-Za-z0-9_-]+$/.test(id) ? id : "";
}

function cleanHash(value) {
    const text = cleanText(value, 128).toLowerCase();
    return /^[a-f0-9]{64}$/.test(text) ? text : "";
}

function cleanBase64Chunk(value) {
    if (typeof value !== "string") return null;
    const text = value.trim();
    if (!text || text.length > 4000) return null;
    if (!/^[A-Za-z0-9+/=_-]+$/.test(text)) return null;
    try {
        const bytes = Buffer.from(text, "base64");
        if (!bytes.length || bytes.length > sharedAssetChunkBytes()) return null;
        const back = bytes.toString("base64").replace(/=+$/, "");
        if (back !== text.replace(/=+$/, "").replace(/\s+/g, "")) return null;
        return bytes;
    } catch (error) {
        return null;
    }
}

function assetRateOk(player) {
    const now = Date.now();
    if (now - player.assetWindowAt > 1000) {
        player.assetWindowAt = now;
        player.assetCount = 0;
    }
    player.assetCount++;
    return player.assetCount <= sharedAssetRatePerSecond();
}

function sharedAssetInfo(id) {
    const asset = sharedAssets.get(cleanAssetId(id));
    if (!asset) return null;
    return {
        id: asset.id,
        size: asset.size,
        sha256: asset.sha256,
        count: asset.chunks.length,
        ownerId: asset.ownerId,
        acceptedAt: asset.acceptedAt
    };
}

function sharedAssetCatalog() {
    return Array.from(sharedAssets.values())
        .map((asset) => sharedAssetInfo(asset.id))
        .sort((a, b) => a.id.localeCompare(b.id));
}

function sendAssetCatalog(player) {
    send(player, {
        type: "assetList",
        assets: sharedAssetCatalog(),
        maxBytes: sharedAssetMaxBytes(),
        chunkBytes: sharedAssetChunkBytes()
    });
}

function handleAssetList(player) {
    if (!sharedAssetsEnabled()) {
        send(player, { type: "assetError", reason: "shared assets are disabled" });
        return;
    }
    sendAssetCatalog(player);
}

function handleAssetBegin(player, message) {
    if (!sharedAssetsEnabled()) {
        send(player, { type: "assetError", reason: "shared assets are disabled" });
        return;
    }
    // begin は全体の60/秒制限と二重に数えない（Rateは小さい通知専用）。
    // ただし短時間に何十回も begin だけ送る人を止めるため、別枠で数える。
    if (!assetRateOk(player)) return;

    const id = cleanAssetId(message.id);
    const uploadId = cleanUploadId(message.uploadId);
    const size = Math.floor(toStrictNumber(message.size, 0, 0, sharedAssetMaxBytes()));
    const count = Math.floor(toStrictNumber(message.count, 0, 0, 100000));
    const sha256 = cleanHash(message.sha256);

    if (!id || !uploadId || !size || !count || !sha256) {
        send(player, { type: "assetError", reason: "bad asset begin" });
        return;
    }

    const maxBytes = sharedAssetMaxBytes();
    if (maxBytes <= 0 || size > maxBytes) {
        send(player, { type: "assetError", reason: "asset too large" });
        return;
    }

    const expectedCount = Math.max(1, Math.ceil(size / sharedAssetChunkBytes()));
    if (count !== expectedCount) {
        send(player, { type: "assetError", reason: "bad chunk count" });
        return;
    }

    for (const [key, up] of Array.from(sharedUploads.entries())) {
        if (up.playerId === player.id) sharedUploads.delete(key);
    }
    player.assetUploadId = uploadId;

    const existing = sharedAssets.get(id);
    if (existing) {
        if (existing.sha256 === sha256 && existing.size === size) {
            send(player, { type: "assetReady", asset: sharedAssetInfo(id), yours: true });
            return;
        }
        send(player, { type: "assetError", reason: "asset id already used with different content" });
        return;
    }

    const now = Date.now();
    if (player.assetLastAt && sharedAssetCooldownMs() > 0 && now - player.assetLastAt < sharedAssetCooldownMs()) {
        send(player, { type: "assetError", reason: "asset cooldown" });
        return;
    }

    if (sharedAssets.size >= sharedAssetSlots()) {
        send(player, { type: "assetError", reason: "asset slots full" });
        return;
    }

    sharedUploads.set(uploadId, {
        uploadId,
        playerId: player.id,
        id,
        size,
        sha256,
        count,
        parts: new Map(),
        startedAt: now
    });

    send(player, { type: "assetBeginOk", uploadId, id, count });
}

function handleAssetChunk(player, message) {
    if (!sharedAssetsEnabled()) return;
    if (!assetRateOk(player)) return;

    const uploadId = cleanUploadId(message.uploadId);
    const upload = uploadId ? sharedUploads.get(uploadId) : null;
    if (!upload || upload.playerId !== player.id) return;

    const index = Math.floor(toStrictNumber(message.index, -1, 0, upload.count - 1));
    if (index < 0 || index >= upload.count) return;

    const bytes = cleanBase64Chunk(message.data);
    if (!bytes) return;

    if (!upload.parts.has(index)) upload.parts.set(index, bytes);
    if (upload.parts.size < upload.count) return;

    const ordered = [];
    let total = 0;
    for (let i = 0; i < upload.count; i++) {
        const part = upload.parts.get(i);
        if (!part) return;
        ordered.push(part);
        total += part.length;
    }

    sharedUploads.delete(uploadId);
    if (player.assetUploadId === uploadId) player.assetUploadId = "";
    player.assetLastAt = Date.now();

    if (total !== upload.size) {
        send(player, { type: "assetError", reason: "asset size mismatch" });
        return;
    }

    const whole = Buffer.concat(ordered, total);
    const hash = cryptoMod.createHash("sha256").update(whole).digest("hex");
    if (hash !== upload.sha256) {
        send(player, { type: "assetError", reason: "asset hash mismatch" });
        return;
    }

    const existing = sharedAssets.get(upload.id);
    if (existing) {
        if (existing.sha256 === upload.sha256) {
            send(player, { type: "assetReady", asset: sharedAssetInfo(upload.id), yours: true });
        } else {
            send(player, { type: "assetError", reason: "asset id already used with different content" });
        }
        return;
    }

    if (sharedAssets.size >= sharedAssetSlots()) {
        send(player, { type: "assetError", reason: "asset slots full" });
        return;
    }

    const asset = {
        id: upload.id,
        size: upload.size,
        sha256: upload.sha256,
        chunks: ordered,
        ownerId: player.id,
        acceptedAt: Date.now()
    };
    sharedAssets.set(asset.id, asset);
    saveSharedAssetToDisk(asset);
    log(`shared asset ready: ${asset.id} (${asset.size} bytes, ${asset.chunks.length} chunks) from ${player.name}`);

    const info = sharedAssetInfo(asset.id);
    broadcast({ type: "assetReady", asset: info });
}

function handleAssetAbort(player, message) {
    const uploadId = cleanUploadId(message.uploadId);
    if (uploadId) sharedUploads.delete(uploadId);
    if (player.assetUploadId === uploadId) player.assetUploadId = "";
}

function handleAssetWant(player, message) {
    if (!sharedAssetsEnabled()) {
        send(player, { type: "assetError", reason: "shared assets are disabled" });
        return;
    }
    if (!assetRateOk(player)) return;

    const id = cleanAssetId(message.id);
    const asset = id ? sharedAssets.get(id) : null;
    if (!asset) return;

    send(player, { type: "assetOffer", asset: sharedAssetInfo(id) });
    for (let i = 0; i < asset.chunks.length; i++) {
        const ok = send(player, {
            type: "assetChunk",
            id: asset.id,
            index: i,
            count: asset.chunks.length,
            size: asset.size,
            sha256: asset.sha256,
            data: asset.chunks[i].toString("base64").replace(/=+$/, "")
        });
        if (!ok) break;
    }
}

function shareAssetFromFile(id, file) {
    const cleanId = cleanAssetId(id);
    if (!cleanId || !sharedAssetsEnabled()) return false;
    if (sharedAssets.has(cleanId)) return false;
    if (sharedAssets.size >= sharedAssetSlots()) return false;

    const base = path.resolve(BASE_DIR);
    const target = path.resolve(base, String(file == null ? "" : file));
    if (target !== base && !target.startsWith(base + path.sep)) return false;
    if (!/\.glb$/i.test(target)) return false;

    let data = null;
    try {
        data = fs.readFileSync(target);
    } catch (error) {
        return false;
    }

    const maxBytes = sharedAssetMaxBytes();
    if (!data.length || data.length > maxBytes) return false;

    const hash = cryptoMod.createHash("sha256").update(data).digest("hex");
    const step = sharedAssetChunkBytes();
    const chunks = [];
    for (let i = 0; i < data.length; i += step) chunks.push(Buffer.from(data.subarray(i, i + step)));

    const asset = {
        id: cleanId,
        size: data.length,
        sha256: hash,
        chunks,
        ownerId: "",
        acceptedAt: Date.now()
    };
    sharedAssets.set(cleanId, asset);
    saveSharedAssetToDisk(asset);
    log(`shared asset ready: ${cleanId} (${asset.size} bytes, ${asset.chunks.length} chunks) from server file`);
    broadcast({ type: "assetReady", asset: sharedAssetInfo(cleanId) });
    return true;
}

// ------------------------------------------------------------------
// Required client mods
// ------------------------------------------------------------------
// Players must install the same client mods themselves. Nothing is
// downloaded from the server. A mod that declares
// Only server-config.json and server mods can add entries here.
// A client can never widen this list by claiming its own mods are
// required. A joiner without a required mod (or with the wrong
// version) is rejected before joining.

const REQUIRED_MOD_LIMIT = 32;

let requiredClientMods = new Map();

function cleanModName(value){
    return cleanText(value, 64).replace(/[^A-Za-z0-9_.-]/g, "");
}

function cleanModVersion(value){
    return cleanText(value, 32).replace(/[^A-Za-z0-9_.\-]/g, "");
}

function setRequiredMod(name, version){
    const cleanName = cleanModName(name);

    if(!cleanName) return false;
    if(!requiredClientMods.has(cleanName) && requiredClientMods.size >= REQUIRED_MOD_LIMIT) return false;

    requiredClientMods.set(cleanName, cleanModVersion(version || ""));
    return true;
}

function requiredModsList(){
    return Array.from(requiredClientMods.entries()).map(([name, version]) => ({ name, version }));
}

function cleanClientMods(raw){
    if(!Array.isArray(raw)) return [];

    const out = [];
    const seen = new Set();

    for(const entry of raw.slice(0, 64)){
        if(!entry || typeof entry !== "object") continue;

        const name = cleanModName(entry.name);

        if(!name || seen.has(name)) continue;
        seen.add(name);

        out.push({
            name,
            version: cleanModVersion(entry.version || "")
        });
    }

    return out;
}

function missingRequiredMods(clientMods){
    const have = new Map();

    for(const entry of clientMods){
        have.set(entry.name, entry.version);
    }

    const missing = [];

    for(const [name, version] of requiredClientMods){
        if(!have.has(name)) missing.push(name);
        else if(version && have.get(name) !== version) missing.push(`${name}@${version}`);
    }

    return missing;
}

// ------------------------------------------------------------------
// HTTP + WebSocket
// ------------------------------------------------------------------

function createServer(){
    const server = http.createServer((request, response) => {
        const url = String(request.url || "").split("?")[0];

        const sendJson = (status, body) => {
            const text = JSON.stringify(body);
            response.writeHead(status, {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": Buffer.byteLength(text),
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "Access-Control-Allow-Origin": "*"
            });
            response.end(text);
        };

        if(url === "/health"){
            sendJson(200, { ok: true, players: players.size, uptime: Math.floor((Date.now() - state.startedAt) / 1000), assets: sharedAssetsEnabled() ? sharedAssets.size : 0 });
            return;
        }

        if(url === "/" || url === "/info"){
            sendJson(200, {
                name: SERVER_NAME,
                version: SERVER_VERSION,
                protocol: PROTOCOL_VERSION,
                motd: state.config.motd,
                players: players.size,
                maxPlayers: state.config.maxPlayers,
                mods: mods.map((mod) => mod.id)
            });
            return;
        }

        sendJson(404, { error: "not found" });
    });

    server.on("clientError", (error, socket) => {
        try{ socket.destroy(); }catch(ignored){}
    });

    // A public server needs a hard cap on sockets, not only on players.
    server.maxConnections = Math.max(64, state.config.maxPlayers * 4);
    server.headersTimeout = 15000;
    server.requestTimeout = 15000;
    server.keepAliveTimeout = 5000;

    attachWebSocketServer(server, {
        path: "/",
        maxPayload: state.config.maxMessageBytes,
        onConnection: acceptConnection
    });

    return server;
}

function listen(server, port, host){
    return new Promise((resolve, reject) => {
        const onError = (error) => {
            server.removeListener("listening", onListening);
            reject(error);
        };

        const onListening = () => {
            server.removeListener("error", onError);
            resolve(server.address());
        };

        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
    });
}

function printBanner(){
    console.log("");
    console.log("  ______                    __     ______                   __");
    console.log(" |  ____|                  / _|   |  ____|                 / _|");
    console.log(" | |__ ___  _ __ ___  ___ | |_    | |__ ___  _ __ ___ ___ | |_");
    console.log(" |  __/ _ \\| '__/ _ \\/ __||  _|   |  __/ _ \\| '__/ _ \\ __||  _|");
    console.log(" | | | (_) | | |  __/ (__ | |     | | | (_) | | |  __/ (__ | |");
    console.log(" |_|  \\___/|_|  \\___|\\___||_|     |_|  \\___/|_|  \\___|\\___||_|");
    console.log("");
    console.log(`  ${SERVER_NAME} v${SERVER_VERSION}`);
    console.log("  Type \"help\" for console commands.");
    console.log("");
}

function printAddresses(port){
    console.log(`  Listening on port ${port}`);
    console.log("");

    for(const address of localAddresses()){
        console.log(`    LAN:    ${address}:${port}`);
    }

    console.log(`    Local:  127.0.0.1:${port}`);
    console.log("");
    console.log("  Share one of these addresses. Players join with IP:port");
    console.log('  in the game with: /connect <ip>:<port>');
    console.log("");
}

// ------------------------------------------------------------------
// Console
// ------------------------------------------------------------------

function consoleCommand(line, server){
    const text = String(line || "").trim();

    if(!text) return;

    const [command, ...rest] = text.split(/\s+/);
    const argument = rest.join(" ");

    switch(command.toLowerCase()){
        case "help":
            console.log("  status              show players and uptime");
            console.log("  say <text>          send a system message to everyone");
            console.log("  kick <id> [reason]  disconnect a player");
            console.log("  mods                list server mods");
            console.log("  reload              reload server mods");
            console.log("  assets              list shared assets (.glb)");
            console.log("  stop                stop the server");
            break;

        case "status": {
            const uptime = Math.floor((Date.now() - state.startedAt) / 1000);
            console.log(`  players: ${players.size}/${state.config.maxPlayers}  uptime: ${uptime}s  mods: ${mods.length}`);

            for(const player of players.values()){
                console.log(`  ${player.id}  ${player.name}  ${player.client.remoteAddress}`);
            }

            break;
        }

        case "say": {
            const sent = systemMessage(argument);
            console.log(`  sent to ${sent} player(s)`);
            break;
        }

        case "kick": {
            const [id, ...reason] = rest;

            if(!id){
                console.log("  usage: kick <id> [reason]");
                break;
            }

            const player = players.get(id);

            if(!player){
                console.log(`  no player with id ${id}`);
                break;
            }

            player.client.close(4001, cleanText(reason.join(" ") || "kicked", 80));
            console.log(`  kicked ${player.name}`);
            break;
        }

        case "mods":
            if(mods.length === 0){
                console.log("  no server mods loaded");
                break;
            }

            for(const mod of mods) console.log(`  ${mod.id}  ${mod.version}`);
            break;

        case "reload":
            loadMods(true);
            console.log(`  reloaded ${mods.length} mod(s)`);
            break;

        case "assets": {
            const list = sharedAssetCatalog();
            if(list.length === 0){
                console.log("  no shared assets");
                break;
            }
            for(const a of list) console.log(`  ${a.id}  ${a.size} bytes  ${a.count} chunks  sha256:${a.sha256.slice(0, 12)}...`);
            break;
        }

        case "stop":
        case "exit":
        case "quit":
            console.log("  stopping...");
            server.close(() => process.exit(0));
            setTimeout(() => process.exit(0), 1500);
            break;

        default:
            console.log(`  unknown command: ${command} (type "help")`);
    }
}

// ------------------------------------------------------------------
// Startup
// ------------------------------------------------------------------

function parseArgs(argv){
    const result = {};

    for(let i = 0; i < argv.length; i++){
        const arg = argv[i];

        if(arg === "--port" || arg === "-p"){
            result.port = toNumber(argv[++i], null, 1, 65535);
        }
        else if(arg.startsWith("--port=")){
            result.port = toNumber(arg.slice(7), null, 1, 65535);
        }
        else if(arg === "--host"){
            result.host = String(argv[++i] || "");
        }
        else if(arg === "--motd"){
            result.motd = cleanText(argv[++i], 120);
        }
        else if(arg === "--max-players"){
            result.maxPlayers = Math.round(toNumber(argv[++i], DEFAULTS.maxPlayers, 1, 128));
        }
        else if(arg === "--no-prompt"){
            result.noPrompt = true;
        }
        else if(arg === "--configure"){
            result.configure = true;
        }
        else if(arg === "--help" || arg === "-h"){
            result.help = true;
        }
    }

    return result;
}

function printUsage(){
    console.log("Usage: ForgetForestServer [options]");
    console.log("");
    console.log("  --port <n>          port to listen on (default 25210)");
    console.log("  --host <addr>       address to bind (default 0.0.0.0)");
    console.log("  --motd <text>       message of the day");
    console.log("  --max-players <n>   player limit (default 32)");
    console.log("  --no-prompt         do not ask questions");
    console.log("  --configure         ask again and rewrite server-config.json");
    console.log("");
}

function ask(question){
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

        rl.question(question, (answer) => {
            rl.close();
            resolve(answer);
        });
    });
}

async function main(){
    const args = parseArgs(process.argv.slice(2));

    if(args.help){
        printUsage();
        return;
    }

    // The config file is written on the first run only. Later runs read it
    // and leave it alone (a missing file means "use the defaults").
    const firstRun = !fs.existsSync(CONFIG_FILE);
    const config = loadConfig();

    if(args.port) config.port = args.port;
    if(args.host) config.host = args.host;
    if(args.motd) config.motd = args.motd;
    if(args.maxPlayers) config.maxPlayers = args.maxPlayers;

    state.config = config;

    for(const entry of config.requiredClientMods || []){
        if(typeof entry === "string") setRequiredMod(entry, "");
        else if(entry && entry.name) setRequiredMod(entry.name, entry.version || "");
    }

    printBanner();

    if(!args.noPrompt && process.stdin.isTTY && (firstRun || args.configure)){
        const answer = await ask(`  Port [${config.port}]: `);
        const chosen = toNumber(answer, null, 1, 65535);

        if(chosen) config.port = chosen;

        const motd = await ask(`  Message of the day [${config.motd}]: `);

        if(motd) config.motd = cleanText(motd, 120);
    }

    state.config = config;

    if(firstRun || args.configure){
        saveConfig(config);
        console.log(`  Wrote ${path.basename(CONFIG_FILE)} (${firstRun ? "first run" : "--configure"}).`);
        console.log("  Edit it and restart to change the port, MOTD or player limit.");
    }

    const restoredAssets = loadSharedAssetsFromDisk();
    if(restoredAssets > 0) console.log(`  Restored ${restoredAssets} shared asset(s) from disk.`);

    loadMods();

    let server = null;

    for(let attempt = 0; attempt < 3; attempt++){
        server = createServer();

        try{
            await listen(server, config.port, config.host);
            break;
        }
        catch(error){
            server.close();

            if(error && error.code === "EADDRINUSE" && process.stdin.isTTY && !args.noPrompt){
                console.log(`  Port ${config.port} is already in use.`);
                const answer = await ask("  Port: ");
                const chosen = toNumber(answer, null, 1, 65535);

                if(!chosen) break;

                config.port = chosen;
                continue;
            }

            if(error && error.code === "EACCES"){
                console.error(`  Cannot start the server: port ${config.port} is blocked.`);
                console.error("  Another program may be using it, or the system blocks it.");
                console.error("  Close that program, or pick a different port.");
                if(process.platform !== "win32" && config.port < 1024){
                    console.error("  Ports below 1024 need administrator rights on Linux/macOS.");
                    console.error("  Pick a port of 1024 or higher, or start with sudo.");
                }
                console.error(`  Edit server-config.json (\"port\": ${config.port}) or run with --port <n>, then start again.`);
                process.exit(1);
            }

            console.error(`  Cannot start the server: ${error && error.message ? error.message : error}`);
            process.exit(1);
        }
    }

    if(!server || !server.listening){
        console.error("  Server did not start.");
        process.exit(1);
    }

    config.port = server.address().port;
    state.config = config;

    printAddresses(config.port);
    console.log("  WARNING: opening this port to the internet lets anyone who knows");
    console.log("  the address join. There is no password. Only open the port if you");
    console.log("  accept that risk. See README.md (Security notes).");
    console.log("  Press Ctrl+C to stop.");
    console.log("");

    setInterval(() => {
        const now = Date.now();

        for(const player of players.values()){
            if(now - player.seenAt > state.config.idleTimeoutMs){
                log(`${player.name} timed out`);
                player.client.close(4004, "timeout");
            }
            else{
                player.client.ping();
            }
        }

        runHooks("tick", { players: playerList(), uptime: Math.floor((now - state.startedAt) / 1000) });
    }, 15000).unref();

    if(process.stdin.isTTY){
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });

        rl.prompt();
        rl.on("line", (line) => {
            consoleCommand(line, server);
            rl.prompt();
        });
    }

    const shutdown = () => {
        console.log("");
        log("stopping server");
        runHooks("shutdown", { players: playerList() });

        for(const player of players.values()){
            player.client.close(1001, "server shutting down");
        }

        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 1200);
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);

    process.on("uncaughtException", (error) => {
        log(`uncaught exception: ${error && error.message ? error.message : error}`);
    });
}

main();
