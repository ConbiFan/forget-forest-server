"use strict";

// Minimal RFC 6455 WebSocket server. No dependencies.
// Only text frames are accepted from clients. Binary frames are rejected.

const crypto = require("crypto");
const { EventEmitter } = require("events");

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const OPCODE = {
    CONT: 0x0,
    TEXT: 0x1,
    BINARY: 0x2,
    CLOSE: 0x8,
    PING: 0x9,
    PONG: 0xa
};

function acceptKey(key){
    return crypto.createHash("sha1").update(key + GUID).digest("base64");
}

function encodeFrame(opcode, payload){
    const length = payload.length;
    let head = null;

    if(length < 126){
        head = Buffer.from([0x80 | opcode, length]);
    }
    else if(length < 65536){
        head = Buffer.alloc(4);
        head[0] = 0x80 | opcode;
        head[1] = 126;
        head.writeUInt16BE(length, 2);
    }
    else{
        head = Buffer.alloc(10);
        head[0] = 0x80 | opcode;
        head[1] = 127;
        head.writeBigUInt64BE(BigInt(length), 2);
    }

    return Buffer.concat([head, payload]);
}

class WebSocketClient extends EventEmitter {
    constructor(socket, options){
        super();

        this.socket = socket;
        this.maxPayload = options.maxPayload;
        this.closed = false;
        this.remoteAddress = String(socket.remoteAddress || "").replace(/^::ffff:/, "");

        this._buffer = Buffer.alloc(0);
        this._fragments = [];
        this._fragmentOpcode = 0;
        this._fragmentSize = 0;
        this._lastSeen = Date.now();

        socket.setNoDelay(true);
        socket.setTimeout(0);
        socket.on("data", (chunk) => this._onData(chunk));
        socket.on("error", () => this._finish("socket error"));
        socket.on("close", () => this._finish("socket closed"));
    }

    get aliveAt(){
        return this._lastSeen;
    }

    sendJSON(value){
        let text = "";

        try{
            text = JSON.stringify(value);
        }
        catch(error){
            return false;
        }

        return this.sendText(text);
    }

    sendText(text){
        if(this.closed) return false;

        const payload = Buffer.from(String(text), "utf8");

        if(payload.length > this.maxPayload) return false;

        try{
            this.socket.write(encodeFrame(OPCODE.TEXT, payload));
            return true;
        }
        catch(error){
            this._finish("write failed");
            return false;
        }
    }

    ping(){
        this._write(OPCODE.PING, Buffer.alloc(0));
    }

    close(code = 1000, reason = ""){
        if(this.closed) return;

        const reasonBytes = Buffer.from(String(reason).slice(0, 100), "utf8");
        const payload = Buffer.alloc(2 + reasonBytes.length);

        payload.writeUInt16BE(code, 0);
        reasonBytes.copy(payload, 2);

        const frame = encodeFrame(OPCODE.CLOSE, payload);

        // Write the close frame and only destroy the socket after it has
        // been flushed, so the client reliably receives the code.
        try{
            this.socket.write(frame, () => this._finish("closed by server"));
        }
        catch(error){
            this._finish("closed by server");
        }

        setTimeout(() => this._finish("closed by server"), 500);
    }

    _write(opcode, payload){
        if(this.closed) return false;

        try{
            this.socket.write(encodeFrame(opcode, payload));
            return true;
        }
        catch(error){
            this._finish("write failed");
            return false;
        }
    }

    _finish(reason){
        if(this.closed) return;

        this.closed = true;

        try{
            this.socket.end();
        }
        catch(error){
            // The socket is already gone.
        }

        try{
            this.socket.destroy();
        }
        catch(error){
            // The socket is already gone.
        }

        this.emit("close", reason);
    }

    _fail(code, reason){
        this.close(code, reason);
    }

    _onData(chunk){
        if(this.closed) return;

        this._lastSeen = Date.now();
        this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;

        try{
            this._readFrames();
        }
        catch(error){
            this._fail(1002, "protocol error");
        }
    }

    _readFrames(){
        while(!this.closed){
            const buffer = this._buffer;

            if(buffer.length < 2) return;

            const first = buffer[0];
            const second = buffer[1];

            const fin = (first & 0x80) !== 0;
            const reserved = first & 0x70;
            const opcode = first & 0x0f;
            const masked = (second & 0x80) !== 0;

            if(reserved !== 0){
                return this._fail(1002, "reserved bits set");
            }

            let length = second & 0x7f;
            let offset = 2;

            if(length === 126){
                if(buffer.length < 4) return;
                length = buffer.readUInt16BE(2);
                offset = 4;
            }
            else if(length === 127){
                if(buffer.length < 10) return;

                const big = buffer.readBigUInt64BE(2);

                if(big > BigInt(this.maxPayload)){
                    return this._fail(1009, "frame too large");
                }

                length = Number(big);
                offset = 10;
            }

            if(length > this.maxPayload){
                return this._fail(1009, "frame too large");
            }

            // Every client frame must be masked.
            if(!masked){
                return this._fail(1002, "unmasked frame");
            }

            if(buffer.length < offset + 4 + length) return;

            const mask = buffer.subarray(offset, offset + 4);
            offset += 4;

            const payload = Buffer.from(buffer.subarray(offset, offset + length));

            for(let i = 0; i < payload.length; i++){
                payload[i] ^= mask[i & 3];
            }

            this._buffer = buffer.subarray(offset + length);

            this._handleFrame(fin, opcode, payload);
        }
    }

    _handleFrame(fin, opcode, payload){
        if(opcode === OPCODE.PING){
            this._write(OPCODE.PONG, payload);
            return;
        }

        if(opcode === OPCODE.PONG){
            return;
        }

        if(opcode === OPCODE.CLOSE){
            const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
            this._write(OPCODE.CLOSE, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0));
            this._finish(`client close ${code}`);
            return;
        }

        if(opcode === OPCODE.BINARY){
            this._fail(1003, "binary not supported");
            return;
        }

        if(opcode === OPCODE.CONT){
            if(!this._fragmentOpcode){
                this._fail(1002, "unexpected continuation");
                return;
            }
        }
        else if(opcode === OPCODE.TEXT){
            if(this._fragmentOpcode){
                this._fail(1002, "nested fragment");
                return;
            }

            this._fragmentOpcode = opcode;
            this._fragmentSize = 0;
            this._fragments = [];
        }
        else{
            this._fail(1002, "unknown opcode");
            return;
        }

        this._fragmentSize += payload.length;

        if(this._fragmentSize > this.maxPayload){
            this._fail(1009, "message too large");
            return;
        }

        this._fragments.push(payload);

        if(!fin) return;

        const full = Buffer.concat(this._fragments);

        this._fragments = [];
        this._fragmentOpcode = 0;
        this._fragmentSize = 0;

        let text = "";

        try{
            text = new TextDecoder("utf-8", { fatal: true }).decode(full);
        }
        catch(error){
            this._fail(1007, "invalid utf-8");
            return;
        }

        this.emit("text", text);
    }
}

/**
 * Attach a WebSocket endpoint to an existing http.Server.
 * Only the given path (or "/" when null) is upgraded.
 */
function attachWebSocketServer(server, options){
    const settings = {
        path: "/",
        maxPayload: 4096,
        onConnection: () => {}
    };

    Object.assign(settings, options || {});

    server.on("upgrade", (request, socket, head) => {
        socket.on("error", () => {
            try{ socket.destroy(); }catch(error){}
        });

        const key = request.headers["sec-websocket-key"];
        const version = String(request.headers["sec-websocket-version"] || "");
        const upgrade = String(request.headers.upgrade || "").toLowerCase();
        const url = String(request.url || "");

        if(upgrade !== "websocket" || !key || version !== "13"){
            socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
            socket.destroy();
            return;
        }

        if(settings.path && settings.path !== "/" && url.split("?")[0] !== settings.path){
            socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
            socket.destroy();
            return;
        }

        const headers = [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${acceptKey(key)}`
        ];

        socket.write(headers.join("\r\n") + "\r\n\r\n");

        const client = new WebSocketClient(socket, { maxPayload: settings.maxPayload });

        if(head && head.length){
            client._onData(head);
        }

        settings.onConnection(client);
    });
}

module.exports = { attachWebSocketServer, WebSocketClient };
