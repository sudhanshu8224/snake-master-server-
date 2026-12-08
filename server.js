const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { WebSocketServer, WebSocket } = require("ws");
const { loadEnvFile } = require("./load-env");

loadEnvFile();

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_HTTP_BODY_BYTES = 16 * 1024;
const MAX_FRAME_BYTES = 1024 * 1024;

function hash(value) {
  return crypto.createHash("sha256").update(value).digest();
}

function safeEqual(left, right) {
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function normalizeIp(value) {
  return value && value.startsWith("::ffff:") ? value.slice(7) : value;
}

function validCountryCode(value) {
  return typeof value === "string" && /^[A-Z]{2}$/.test(value);
}

function createApp(options = {}) {
  const config = {
    adminPassword: options.adminPassword || process.env.ADMIN_PASSWORD || "",
    host: options.host || process.env.HOST || "127.0.0.1",
    port: Number(options.port === undefined ? (process.env.PORT || 8787) : options.port),
    production: options.production === undefined ? process.env.NODE_ENV === "production" : options.production,
    dataDir: options.dataDir || process.env.DATA_DIR || path.join(__dirname, "data"),
    countryHeader: (options.countryHeader || process.env.COUNTRY_HEADER || "cf-ipcountry").toLowerCase(),
    trustedProxyIps: new Set(
      (options.trustedProxyIps === undefined ? (process.env.TRUSTED_PROXY_IPS || "") : options.trustedProxyIps)
        .split(",").map((ip) => normalizeIp(ip.trim())).filter(Boolean)
    ),
  };
  if (config.adminPassword.length < 16) {
    throw new Error("ADMIN_PASSWORD must be set to at least 16 characters.");
  }
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error("PORT must be a valid TCP port.");
  }
  if (!/^[a-z0-9-]+$/.test(config.countryHeader)) {
    throw new Error("COUNTRY_HEADER must contain only lowercase letters, digits, or hyphens.");
  }

  fs.mkdirSync(config.dataDir, { recursive: true });
  const statePath = path.join(config.dataDir, "state.json");
  let state = { devices: {}, blockedCountries: [] };
  if (fs.existsSync(statePath)) {
    try {
      state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    } catch (error) {
      throw new Error(`Could not read ${statePath}: ${error.message}`);
    }
    if (!state || !state.devices || typeof state.devices !== "object" ||
        Array.isArray(state.devices) || !Array.isArray(state.blockedCountries)) {
      throw new Error(`Invalid state file: ${statePath}`);
    }
  }

  const sessions = new Map();
  const rateLimits = new Map();
  const connectedDevices = new Map();
  const viewers = new Map();
  const connectionCountries = new Map();
  const codes = new Map();
  const codeByDevice = new Map();
  const adminPasswordHash = hash(config.adminPassword);

  function persistState() {
    const temporaryPath = `${statePath}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(temporaryPath, statePath);
  }

  function requestIp(req) {
    return normalizeIp(req.socket.remoteAddress || "unknown");
  }

  function countryForRequest(req) {
    if (!config.trustedProxyIps.has(requestIp(req))) return null;
    const raw = req.headers[config.countryHeader];
    if (typeof raw !== "string") return null;
    const country = raw.trim().toUpperCase();
    return validCountryCode(country) ? country : null;
  }

  function countryAllowed(req) {
    if (state.blockedCountries.length === 0) return true;
    const country = countryForRequest(req);
    return country !== null && !state.blockedCountries.includes(country);
  }

  function rateAllowed(key, limit) {
    const now = Date.now();
    const existing = rateLimits.get(key);
    if (!existing || now - existing.startedAt >= RATE_WINDOW_MS) {
      rateLimits.set(key, { startedAt: now, count: 1 });
      return true;
    }
    existing.count += 1;
    return existing.count <= limit;
  }

  function sendJson(res, status, value, headers = {}) {
    const body = JSON.stringify(value);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...headers,
    });
    res.end(body);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
        if (Buffer.byteLength(body) > MAX_HTTP_BODY_BYTES) {
          reject(Object.assign(new Error("Request body is too large."), { status: 413 }));
          req.destroy();
        }
      });
      req.on("end", () => {
        try {
          resolve(JSON.parse(body || "{}"));
        } catch {
          reject(Object.assign(new Error("Invalid JSON request body."), { status: 400 }));
        }
      });
      req.on("error", reject);
    });
  }

  function parseCookies(req) {
    const result = {};
    for (const part of (req.headers.cookie || "").split(";")) {
      const separator = part.indexOf("=");
      if (separator > 0) {
        result[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
      }
    }
    return result;
  }

  function adminSession(req) {
    const sessionId = parseCookies(req).sm_admin;
    if (!sessionId) return false;
    const expiresAt = sessions.get(sessionId);
    if (!expiresAt || expiresAt <= Date.now()) {
      sessions.delete(sessionId);
      return false;
    }
    return sessionId;
  }

  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  function issuePairCode(deviceId) {
    if (state.devices[deviceId]?.blocked) {
      return null;
    }
    const priorCode = codeByDevice.get(deviceId);
    if (priorCode) codes.delete(priorCode);
    let code;
    do {
      code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    } while (codes.has(code));
    const expiresAt = Date.now() + PAIR_CODE_TTL_MS;
    codes.set(code, { deviceId, expiresAt });
    codeByDevice.set(deviceId, code);
    const socket = connectedDevices.get(deviceId);
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "pairing_code", code, expiresAt }));
    }
    return { code, expiresAt };
  }

  function safeDeviceList() {
    const now = Date.now();
    return Object.entries(state.devices).map(([id, device]) => {
      const code = codeByDevice.get(id);
      const activeCode = code && codes.get(code);
      return {
        id,
        name: device.name,
        createdAt: device.createdAt,
        lastSeenAt: device.lastSeenAt,
        online: connectedDevices.has(id),
        pairingCode: activeCode && activeCode.expiresAt > now ? code : null,
        pairingCodeExpiresAt: activeCode && activeCode.expiresAt > now ? activeCode.expiresAt : null,
        countryCode: device.countryCode || null,
        blocked: Boolean(device.blocked),
        type: device.sourceType === "computer" ? "Computer" : "Android",
      };
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    try {
      if (req.method === "GET" && url.pathname === "/api/health") {
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "GET" && url.pathname === "/api/admin/session") {
        return sendJson(res, 200, { authenticated: Boolean(adminSession(req)) });
      }
      if (req.method === "POST" && url.pathname === "/api/admin/login") {
        if (!sameOrigin(req)) return sendJson(res, 403, { error: "Request origin was rejected." });
        const key = `login:${requestIp(req)}`;
        if (!rateAllowed(key, 10)) return sendJson(res, 429, { error: "Too many login attempts. Try again later." });
        const body = await readJson(req);
        const supplied = hash(typeof body.password === "string" ? body.password : "");
        if (!safeEqual(supplied, adminPasswordHash)) {
          return sendJson(res, 401, { error: "Invalid admin password." });
        }
        const sessionId = crypto.randomBytes(32).toString("base64url");
        sessions.set(sessionId, Date.now() + SESSION_TTL_MS);
        const secure = config.production ? "; Secure" : "";
        return sendJson(res, 200, { authenticated: true }, {
          "Set-Cookie": `sm_admin=${sessionId}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
        });
      }
      if (req.method === "POST" && url.pathname === "/api/admin/logout") {
        if (!sameOrigin(req)) return sendJson(res, 403, { error: "Request origin was rejected." });
        const sessionId = adminSession(req);
        if (sessionId) sessions.delete(sessionId);
        return sendJson(res, 200, { authenticated: false }, {
          "Set-Cookie": "sm_admin=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0",
        });
      }
      if (url.pathname.startsWith("/api/admin/")) {
        if (!adminSession(req)) return sendJson(res, 401, { error: "Admin login required." });
        if (req.method === "GET" && url.pathname === "/api/admin/devices") {
          return sendJson(res, 200, { devices: safeDeviceList(), blockedCountries: state.blockedCountries });
        }
        if (req.method === "PUT" && url.pathname === "/api/admin/blocked-countries") {
          if (!sameOrigin(req)) return sendJson(res, 403, { error: "Request origin was rejected." });
          const body = await readJson(req);
          if (!Array.isArray(body.countries) ||
              body.countries.some((country) => !validCountryCode(country)) ||
              new Set(body.countries).size !== body.countries.length) {
            return sendJson(res, 400, { error: "Use a unique list of two-letter uppercase country codes." });
          }
          state.blockedCountries = body.countries;
          persistState();
          for (const client of wss.clients) {
            const country = connectionCountries.get(client);
            if (country === null || country === undefined || state.blockedCountries.includes(country)) {
              client.close(1008, "Country restricted by admin.");
            }
          }
          return sendJson(res, 200, { blockedCountries: state.blockedCountries });
        }
        const blockMatch = url.pathname.match(/^\/api\/admin\/devices\/([a-f0-9-]{36})\/block$/);
        if (req.method === "PUT" && blockMatch) {
          if (!sameOrigin(req)) return sendJson(res, 403, { error: "Request origin was rejected." });
          const device = state.devices[blockMatch[1]];
          const body = await readJson(req);
          if (!device) return sendJson(res, 404, { error: "Device not found." });
          if (typeof body.blocked !== "boolean") {
            return sendJson(res, 400, { error: "The blocked field must be true or false." });
          }
          device.blocked = body.blocked;
          persistState();
          if (device.blocked) {
            const socket = connectedDevices.get(blockMatch[1]);
            if (socket) socket.close(1008, "Device blocked by admin.");
          }
          return sendJson(res, 200, { blocked: device.blocked });
        }
        const stopMatch = url.pathname.match(/^\/api\/admin\/devices\/([a-f0-9-]{36})\/stop-sharing$/);
        if (req.method === "POST" && stopMatch) {
          if (!sameOrigin(req)) return sendJson(res, 403, { error: "Request origin was rejected." });
          const deviceId = stopMatch[1];
          const deviceSocket = connectedDevices.get(deviceId);
          if (!state.devices[deviceId] || !deviceSocket || deviceSocket.readyState !== WebSocket.OPEN) {
            return sendJson(res, 404, { error: "That device is not connected." });
          }
          deviceSocket.send(JSON.stringify({ type: "admin_stop_sharing" }));
          const viewer = viewers.get(deviceId);
          if (viewer && viewer.readyState === WebSocket.OPEN) {
            viewer.send(JSON.stringify({ type: "sharing_stopped" }));
            viewer.close(1000, "Sharing stopped by admin.");
          }
          return sendJson(res, 200, { stopped: true });
        }
        const requestSharingMatch = url.pathname.match(/^\/api\/admin\/devices\/([a-f0-9-]{36})\/request-sharing$/);
        if (req.method === "POST" && requestSharingMatch) {
          if (!sameOrigin(req)) return sendJson(res, 403, { error: "Request origin was rejected." });
          const deviceId = requestSharingMatch[1];
          const device = state.devices[deviceId];
          const deviceSocket = connectedDevices.get(deviceId);
          if (!device || !deviceSocket || deviceSocket.readyState !== WebSocket.OPEN) {
            return sendJson(res, 404, { error: "That device is not connected." });
          }
          if (device.sourceType === "computer") {
            return sendJson(res, 409, { error: "Sharing requests are available only for Android devices." });
          }
          if (!rateAllowed(`admin-share-request:${deviceId}`, 3)) {
            return sendJson(res, 429, { error: "Too many sharing requests. Try again later." });
          }
          deviceSocket.send(JSON.stringify({ type: "admin_request_sharing" }));
          return sendJson(res, 202, { requested: true });
        }
        const codeMatch = url.pathname.match(/^\/api\/admin\/devices\/([a-f0-9-]{36})\/pairing-code$/);
        if (req.method === "POST" && codeMatch) {
          if (!sameOrigin(req)) return sendJson(res, 403, { error: "Request origin was rejected." });
          const deviceId = codeMatch[1];
          if (!state.devices[deviceId] || !connectedDevices.has(deviceId)) {
            return sendJson(res, 404, { error: "That device is not connected." });
          }
          const pairing = issuePairCode(deviceId);
          return sendJson(res, 200, pairing);
        }
        return sendJson(res, 404, { error: "Admin endpoint not found." });
      }
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/home")) return serveFile(res, "share.html");
      if (req.method === "GET" && url.pathname === "/viewer") return serveFile(res, "viewer.html");
      if (req.method === "GET" && url.pathname === "/share") return serveFile(res, "share.html");
      if (req.method === "GET" && url.pathname === "/admin") {
        return serveFile(res, "admin.html");
      }
      if (req.method === "GET" && url.pathname.startsWith("/assets/")) {
        const filename = path.basename(url.pathname);
        if (filename === "app.js" || filename === "styles.css") return serveFile(res, filename);
      }
      return sendJson(res, 404, { error: "Not found." });
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      const status = error.status || 500;
      if (status >= 500) console.error("HTTP request failed:", error.message);
      return sendJson(res, status, { error: status >= 500 ? "Internal server error." : error.message });
    }
  });

  function serveFile(res, filename) {
    const filePath = path.join(__dirname, "public", filename);
    const contentType = filename.endsWith(".html") ? "text/html; charset=utf-8" :
      filename.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8";
    try {
      const body = fs.readFileSync(filePath);
      res.writeHead(200, {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' blob: data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      });
      res.end(body);
    } catch (error) {
      console.error("Could not serve static file:", error.message);
      sendJson(res, 500, { error: "Could not serve the requested page." });
    }
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES,
    perMessageDeflate: false,
  });

  server.on("upgrade", (req, socket, head) => {
    if (new URL(req.url, "http://localhost").pathname !== "/ws") {
      socket.destroy();
      return;
    }
    if (!countryAllowed(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws, req) => {
    let role = null;
    let deviceId = null;
    let viewerDeviceId = null;
    let initialized = false;
    const ip = requestIp(req);
    connectionCountries.set(ws, countryForRequest(req));

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        if (role === "device" && viewerDeviceId === null) {
          const viewer = viewers.get(deviceId);
          if (viewer && viewer.readyState === WebSocket.OPEN) viewer.send(data, { binary: true });
        }
        return;
      }
      try {
        const message = JSON.parse(data.toString());
        if (!initialized) {
          initialized = true;
          if (message.type === "device_register" || message.type === "screen_register") {
            if (!rateAllowed(`device:${ip}`, 60)) {
              ws.close(1008, "Too many device registrations.");
              return;
            }
            if (typeof message.deviceId !== "string" || !/^[a-f0-9-]{36}$/.test(message.deviceId) ||
                typeof message.secret !== "string" || message.secret.length < 32 ||
                typeof message.name !== "string" || message.name.trim().length < 1 || message.name.trim().length > 64) {
              ws.close(1008, "Invalid device registration.");
              return;
            }
            const candidateHash = hash(message.secret);
            const stored = state.devices[message.deviceId];
            if (stored && !safeEqual(candidateHash, Buffer.from(stored.secretHash, "hex"))) {
              ws.close(1008, "Device authentication failed.");
              return;
            }
            if (stored?.blocked) {
              ws.close(1008, "Device blocked by admin.");
              return;
            }
            const now = new Date().toISOString();
            const countryCode = countryForRequest(req);
            const sourceType = message.type === "screen_register" ? "computer" : "android";
            if (!stored) {
              state.devices[message.deviceId] = {
                name: message.name.trim(),
                secretHash: candidateHash.toString("hex"),
                createdAt: now,
                lastSeenAt: now,
                countryCode,
                sourceType,
              };
            } else {
              stored.name = message.name.trim();
              stored.lastSeenAt = now;
              stored.sourceType = sourceType;
              if (countryCode) stored.countryCode = countryCode;
            }
            persistState();
            deviceId = message.deviceId;
            role = "device";
            const prior = connectedDevices.get(deviceId);
            if (prior && prior !== ws) prior.close(1008, "Device reconnected.");
            connectedDevices.set(deviceId, ws);
            const pairing = issuePairCode(deviceId);
            if (!pairing) {
              ws.close(1008, "Device blocked by admin.");
              return;
            }
            ws.send(JSON.stringify({ type: "registered", deviceId, pairingCode: pairing.code, expiresAt: pairing.expiresAt }));
            return;
          }
          if (message.type === "viewer_pair") {
            if (!rateAllowed(`pair:${ip}`, 20)) {
              ws.close(1008, "Too many pairing attempts.");
              return;
            }
            if (typeof message.code !== "string" || !/^\d{6}$/.test(message.code)) {
              ws.send(JSON.stringify({ type: "error", message: "Enter a valid six-digit code." }));
              return;
            }
            const pairing = codes.get(message.code);
            if (!pairing || pairing.expiresAt <= Date.now() || viewers.has(pairing.deviceId) ||
                state.devices[pairing.deviceId]?.blocked) {
              ws.send(JSON.stringify({ type: "error", message: "Code is invalid, expired, or already in use." }));
              return;
            }
            const deviceSocket = connectedDevices.get(pairing.deviceId);
            if (!deviceSocket || deviceSocket.readyState !== WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "error", message: "The screen-sharing device is not connected." }));
              return;
            }
            role = "viewer";
            deviceId = pairing.deviceId;
            viewerDeviceId = pairing.deviceId;
            codes.delete(message.code);
            codeByDevice.delete(pairing.deviceId);
            viewers.set(pairing.deviceId, ws);
            ws.send(JSON.stringify({ type: "paired", deviceName: state.devices[pairing.deviceId].name }));
            deviceSocket.send(JSON.stringify({ type: "viewer_connected" }));
            return;
          }
          ws.close(1008, "Unknown connection role.");
          return;
        }
        if (role === "device" && message.type === "ping") {
          const device = state.devices[deviceId];
          if (device) {
            device.lastSeenAt = new Date().toISOString();
            persistState();
          }
          return;
        }
        if (role === "device" && message.type === "sharing_stopped") {
          const viewer = viewers.get(deviceId);
          if (viewer && viewer.readyState === WebSocket.OPEN) {
            viewer.send(JSON.stringify({ type: "sharing_stopped" }));
          }
        }
      } catch (error) {
        console.error("WebSocket message failed:", error.message);
        ws.close(1011, "Could not process message.");
      }
    });

    ws.on("close", () => {
      connectionCountries.delete(ws);
      if (role === "device" && connectedDevices.get(deviceId) === ws) {
        connectedDevices.delete(deviceId);
        const viewer = viewers.get(deviceId);
        if (viewer) viewer.close(1001, "Phone disconnected.");
        const code = codeByDevice.get(deviceId);
        if (code) codes.delete(code);
        codeByDevice.delete(deviceId);
      }
      if (role === "viewer" && viewerDeviceId && viewers.get(viewerDeviceId) === ws) {
        viewers.delete(viewerDeviceId);
        if (connectedDevices.has(viewerDeviceId)) issuePairCode(viewerDeviceId);
      }
    });
    ws.on("error", (error) => console.error("WebSocket transport error:", error.message));
  });

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [code, pairing] of codes) {
      if (pairing.expiresAt <= now) {
        codes.delete(code);
        if (codeByDevice.get(pairing.deviceId) === code) {
          codeByDevice.delete(pairing.deviceId);
          if (connectedDevices.has(pairing.deviceId) && !viewers.has(pairing.deviceId)) {
            issuePairCode(pairing.deviceId);
          }
        }
      }
    }
    for (const [id, expiresAt] of sessions) if (expiresAt <= now) sessions.delete(id);
    for (const [key, record] of rateLimits) {
      if (now - record.startedAt >= RATE_WINDOW_MS) rateLimits.delete(key);
    }
  }, 30_000);
  cleanupTimer.unref();

  return {
    server,
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, () => {
          server.removeListener("error", reject);
          resolve(server.address());
        });
      });
    },
    close() {
      clearInterval(cleanupTimer);
      for (const ws of wss.clients) ws.close();
      return new Promise((resolve) => {
        wss.close(() => server.close(() => resolve()));
      });
    },
    getState: () => state,
  };
}

if (require.main === module) {
  try {
    const app = createApp();
    app.listen().then((address) => {
      console.log(`Snake Master service listening on ${address.address}:${address.port}`);
    }).catch((error) => {
      console.error("Could not start service:", error.message);
      process.exitCode = 1;
    });
  } catch (error) {
    console.error("Could not configure service:", error.message);
    process.exitCode = 1;
  }
}

module.exports = { createApp, validCountryCode };
