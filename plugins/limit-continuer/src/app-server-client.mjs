import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import readline from "node:readline";
import { resolveCodexBin, resolveControlSocketPath } from "./paths.mjs";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf), "utf8");
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

export class AppServerClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.codexBin = options.codexBin || resolveCodexBin();
    this.clientName = options.clientName || "limit-continuer";
    this.clientVersion = options.clientVersion || "0.1.0";
    this.logger = options.logger || (() => {});
    this.proc = null;
    this.rl = null;
    this.wsStream = null;
    this.nextId = 1;
    this.pending = new Map();
    this.connected = false;
    this.transportMode = null;
    this.closing = false;
  }

  async connect() {
    this.closing = false;

    if (process.env.LIMIT_CONTINUER_APP_SERVER_CMD || process.env.LIMIT_CONTINUER_APP_SERVER_ARGS) {
      const cmd = process.env.LIMIT_CONTINUER_APP_SERVER_CMD || this.codexBin;
      const args = process.env.LIMIT_CONTINUER_APP_SERVER_ARGS
        ? JSON.parse(process.env.LIMIT_CONTINUER_APP_SERVER_ARGS)
        : ["app-server"];
      await this._connectWith(cmd, args, "custom");
      return;
    }

    const sockPath = resolveControlSocketPath();

    if (process.env.LIMIT_CONTINUER_WS_UNIX_SOCK) {
      try {
        await this._connectViaUnixWebSocket(sockPath);
        return;
      } catch (err) {
        if (process.env.LIMIT_CONTINUER_WS_UNIX_SOCK_ONLY === "1") throw err;
        this.logger(`custom unix-ws attempt failed: ${err.message}`);
      }
    } else {
      // 1. Prefer live shared daemon control socket via RFC 6455 WebSocket (ws://localhost/rpc)
      if (fs.existsSync(sockPath)) {
        try {
          await this._connectViaUnixWebSocket(sockPath);
          return;
        } catch (err) {
          this.logger(`app-server unix-ws attempt 1 failed: ${err.message}`);
        }
      }

      // 2. Try starting the local shared daemon and connecting via unix-ws
      try {
        spawnSync(this.codexBin, ["app-server", "daemon", "start"], {
          timeout: 8000,
          stdio: "ignore",
          env: process.env,
        });
        if (fs.existsSync(sockPath)) {
          await this._connectViaUnixWebSocket(sockPath);
          return;
        }
      } catch (err) {
        this.logger(`app-server daemon start + unix-ws failed: ${err.message}`);
      }
    }

    // 3. Fallback: direct stdio app-server
    await this._connectWith(this.codexBin, ["app-server"], "stdio");
  }

  async _connectViaUnixWebSocket(sockPath) {
    const socket = net.createConnection(sockPath);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`unix socket connect timeout: ${sockPath}`));
      }, 4000);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    await this._connectViaWebSocketStream(socket, "unix-ws");
  }

  async _connectViaWebSocketStream(stream, mode = "unix-ws") {
    this._cleanupTransport();
    this.wsStream = stream;
    this.transportMode = mode;
    this.connected = false;

    const wsKey = crypto.randomBytes(16).toString("base64");
    const expectedAccept = crypto
      .createHash("sha1")
      .update(wsKey + WS_GUID)
      .digest("base64");

    let upgraded = false;
    let buf = Buffer.alloc(0);
    let fragOpcode = null;
    let fragChunks = [];

    let resolveUpgrade;
    let rejectUpgrade;
    const upgradePromise = new Promise((resolve, reject) => {
      resolveUpgrade = resolve;
      rejectUpgrade = reject;
    });

    const upgradeTimer = setTimeout(() => {
      if (!upgraded) {
        rejectUpgrade(new Error("WebSocket upgrade timeout"));
      }
    }, 5000);

    const onDisconnect = (reason) => {
      clearTimeout(upgradeTimer);
      if (!upgraded) {
        rejectUpgrade(new Error(`WebSocket closed before upgrade: ${reason}`));
      }
      if (this.wsStream !== stream) return;
      const wasConnected = this.connected;
      this.connected = false;
      this._rejectAllPending(new Error(reason));
      this._cleanupTransport();
      if (wasConnected && !this.closing) {
        this.emit("close", reason);
      }
    };

    const handleFramePayload = (opcode, payloadBuf) => {
      if (opcode === 0x1) {
        this._handleIncomingJsonText(payloadBuf.toString("utf8"));
      } else if (opcode === 0x9) {
        // Ping -> reply with masked Pong
        try {
          if (this.wsStream && !this.wsStream.destroyed) {
            this.wsStream.write(encodeWsFrame(0xA, payloadBuf));
          }
        } catch {
          // ignore
        }
      } else if (opcode === 0x8) {
        onDisconnect("WebSocket close frame received");
      }
    };

    const drainWsFrames = () => {
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buf.length < 4) return;
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buf.length < 10) return;
          payloadLen = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }

        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + payloadLen) return;

        let payload = buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
        if (masked) {
          const maskKey = buf.subarray(offset, offset + 4);
          const unmasked = Buffer.alloc(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i] ^ maskKey[i & 3];
          }
          payload = unmasked;
        } else {
          payload = Buffer.from(payload);
        }

        buf = buf.subarray(offset + maskLen + payloadLen);

        if (opcode >= 0x8) {
          // Control frames can appear between fragments
          handleFramePayload(opcode, payload);
          continue;
        }

        if (opcode !== 0x0) {
          if (fin) {
            handleFramePayload(opcode, payload);
          } else {
            fragOpcode = opcode;
            fragChunks = [payload];
          }
        } else if (fragOpcode != null) {
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks);
            const op = fragOpcode;
            fragOpcode = null;
            fragChunks = [];
            handleFramePayload(op, full);
          }
        }
      }
    };

    stream.on("data", (chunk) => {
      buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      if (!upgraded) {
        const headerEnd = buf.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerText = buf.subarray(0, headerEnd).toString("utf8");
        buf = buf.subarray(headerEnd + 4);
        const lines = headerText.split("\r\n");
        const statusLine = lines[0] || "";
        if (!/^HTTP\/1\.1\s+101\b/i.test(statusLine)) {
          clearTimeout(upgradeTimer);
          rejectUpgrade(new Error(`Unexpected WebSocket upgrade response: ${statusLine}`));
          this._cleanupTransport();
          return;
        }
        const acceptLine = lines.find((l) => /^sec-websocket-accept:/i.test(l));
        const acceptVal = acceptLine ? acceptLine.split(":").slice(1).join(":").trim() : "";
        if (acceptVal && acceptVal !== expectedAccept) {
          clearTimeout(upgradeTimer);
          rejectUpgrade(new Error("Invalid Sec-WebSocket-Accept header"));
          this._cleanupTransport();
          return;
        }
        upgraded = true;
        clearTimeout(upgradeTimer);
        resolveUpgrade();
      }
      if (upgraded && buf.length > 0) {
        drainWsFrames();
      }
    });

    stream.on("error", (err) => onDisconnect(`stream error: ${err.message}`));
    stream.on("close", () => onDisconnect("stream closed"));
    stream.on("end", () => onDisconnect("stream ended"));

    stream.write(
      [
        "GET /rpc HTTP/1.1",
        "Host: localhost",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n")
    );

    try {
      await upgradePromise;
      const initResult = await this.request(
        "initialize",
        {
          clientInfo: {
            name: this.clientName,
            version: this.clientVersion,
          },
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
          },
        },
        6000
      );
      this._writeLine({ jsonrpc: "2.0", method: "initialized" });
      this.connected = true;
      this.logger(`connected to app-server via ${mode} (${initResult?.userAgent || "ok"})`);
    } catch (err) {
      this._cleanupTransport();
      throw err;
    }
  }

  async _connectWith(cmd, args, mode) {
    this._cleanupTransport();

    const proc = spawn(cmd, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    this.proc = proc;
    this.transportMode = mode;
    this.connected = false;

    let stderrTail = "";
    proc.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1000);
    });

    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.rl = rl;

    rl.on("line", (line) => {
      this._handleIncomingJsonText(line);
    });

    const onDisconnect = (reason) => {
      if (this.proc !== proc) return;
      const wasConnected = this.connected;
      this.connected = false;
      this._rejectAllPending(new Error(reason + (stderrTail ? ` (${stderrTail.trim()})` : "")));
      this._cleanupTransport();
      if (wasConnected && !this.closing) {
        this.emit("close", reason);
      }
    };

    proc.on("error", (err) => onDisconnect(`process error: ${err.message}`));
    proc.on("exit", (code, signal) => onDisconnect(`process exited (code=${code}, signal=${signal})`));

    try {
      const initResult = await this.request(
        "initialize",
        {
          clientInfo: {
            name: this.clientName,
            version: this.clientVersion,
          },
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
          },
        },
        6000
      );
      this._writeLine({ jsonrpc: "2.0", method: "initialized" });
      this.connected = true;
      this.logger(`connected to app-server via ${mode} (${initResult?.userAgent || "ok"})`);
    } catch (err) {
      this._cleanupTransport();
      throw err;
    }
  }

  _handleIncomingJsonText(text) {
    const trimmed = String(text || "").trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (Object.prototype.hasOwnProperty.call(msg, "id") && msg.id != null) {
      const entry = this.pending.get(msg.id);
      if (entry) {
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || `RPC error ${msg.error.code}`);
          err.code = msg.error.code;
          err.data = msg.error.data;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    if (typeof msg.method === "string") {
      this.emit("notification", msg.method, msg.params || {});
    }
  }

  _writeLine(obj) {
    if (this.wsStream) {
      if (this.wsStream.destroyed) {
        throw new Error("app-server WebSocket stream is not writable");
      }
      this.wsStream.write(encodeWsFrame(0x1, JSON.stringify(obj)));
      return;
    }
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error("app-server stdin is not writable");
    }
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  request(method, params, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const hasWs = Boolean(this.wsStream && !this.wsStream.destroyed);
      const hasProc = Boolean(this.proc && !this.proc.killed && this.proc.stdin && !this.proc.stdin.destroyed);
      if (!hasWs && !hasProc) {
        reject(new Error(`app-server not connected (method=${method})`));
        return;
      }

      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      try {
        const payload =
          params === undefined
            ? { jsonrpc: "2.0", id, method }
            : { jsonrpc: "2.0", id, method, params };
        this._writeLine(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  _rejectAllPending(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  _cleanupTransport() {
    if (this.wsStream) {
      const s = this.wsStream;
      this.wsStream = null;
      try {
        s.destroy();
      } catch {
        // ignore
      }
    }
    if (this.rl) {
      try {
        this.rl.close();
      } catch {
        // ignore
      }
      this.rl = null;
    }
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try {
        p.stdin?.end();
      } catch {
        // ignore
      }
      try {
        if (!p.killed) p.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }

  close() {
    this.closing = true;
    this.connected = false;
    this._rejectAllPending(new Error("client closed"));
    this._cleanupTransport();
  }
}
