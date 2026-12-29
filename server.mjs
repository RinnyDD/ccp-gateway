import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  anthropicToOpenAiResponse,
  createAnthropicToOpenAiStream,
  openAiToAnthropicRequest,
} from "./openai-bridge.mjs";

const PLACEHOLDER_TOKENS = new Set([
  "REPLACE_WITH_RANDOM_SECRET",
  "changeme",
  "your-token-here",
]);

const ALLOWED_ROUTES = new Map([
  ["/v1/messages", new Set(["POST"])],
  ["/v1/messages/count_tokens", new Set(["POST"])],
  ["/v1/chat/completions", new Set(["POST"])],
  ["/v1/responses", new Set(["POST"])],
  ["/v1/models", new Set(["GET"])],
]);

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

function sha256(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

export function loadDotEnv(filePath = path.resolve(process.cwd(), ".env")) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

export function parseTokens(raw) {
  if (!raw || typeof raw !== "string") {
    throw new Error("GATEWAY_TOKENS is required (comma-separated list).");
  }
  const tokens = [];
  const entries = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (entries.length === 0) {
    throw new Error("GATEWAY_TOKENS must contain at least one token.");
  }

  entries.forEach((entry, index) => {
    const colon = entry.indexOf(":");
    const label =
      colon > 0 ? entry.slice(0, colon).trim() : `token-${index + 1}`;
    const secret = colon > 0 ? entry.slice(colon + 1).trim() : entry;

    if (!secret) {
      throw new Error(`Empty secret for token entry "${label}".`);
    }
    if (PLACEHOLDER_TOKENS.has(secret)) {
      throw new Error(
        `Placeholder token detected for "${label}". Replace it with a strong random secret.`
      );
    }
    tokens.push({ label, digest: sha256(secret) });
  });

  return tokens;
}

function parseNonNegativeInt(raw, fallback, name) {
  if (raw === undefined || raw === "") return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`${name} must be a non-negative integer.`);
  }
  return num;
}

const UNSUPPORTED_CHAT_PARAMS = [
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "presence_penalty",
  "frequency_penalty",
];

function stripUnsupportedChatParams(body) {
  try {
    const parsed = JSON.parse(body.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return body;
    }
    let changed = false;
    for (const key of UNSUPPORTED_CHAT_PARAMS) {
      if (key in parsed) {
        delete parsed[key];
        changed = true;
      }
    }
    return changed ? Buffer.from(JSON.stringify(parsed), "utf8") : body;
  } catch {
    return body;
  }
}

export function loadConfig(env = process.env) {
  const upstreamRaw = env.UPSTREAM_URL || "http://127.0.0.1:18765";
  const upstreamUrl = new URL(upstreamRaw);
  if (upstreamUrl.protocol !== "http:" && upstreamUrl.protocol !== "https:") {
    throw new Error("UPSTREAM_URL must use http:// or https://.");
  }

  const host = env.GATEWAY_HOST || "127.0.0.1";
  const port = parseNonNegativeInt(env.GATEWAY_PORT, 8787, "GATEWAY_PORT");
  const rateLimitPerMin = parseNonNegativeInt(
    env.RATE_LIMIT_PER_MIN,
    30,
    "RATE_LIMIT_PER_MIN"
  );
  const dailyLimitPerToken = parseNonNegativeInt(
    env.DAILY_LIMIT_PER_TOKEN,
    0,
    "DAILY_LIMIT_PER_TOKEN"
  );
  const maxInflightPerToken = parseNonNegativeInt(
    env.MAX_INFLIGHT_PER_TOKEN,
    2,
    "MAX_INFLIGHT_PER_TOKEN"
  );
  const maxBodyBytes = parseNonNegativeInt(
    env.MAX_BODY_BYTES,
    10 * 1024 * 1024,
    "MAX_BODY_BYTES"
  );
  const upstreamTimeoutMs = parseNonNegativeInt(
    env.UPSTREAM_TIMEOUT_MS,
    300_000,
    "UPSTREAM_TIMEOUT_MS"
  );

  return {
    host,
    port,
    upstreamUrl,
    tokens: parseTokens(env.GATEWAY_TOKENS),
    rateLimitPerMin,
    dailyLimitPerToken,
    maxInflightPerToken,
    maxBodyBytes,
    upstreamTimeoutMs,
    upstreamAuthToken: env.UPSTREAM_AUTH_TOKEN || "unused",
    trustProxy: String(env.TRUST_PROXY).toLowerCase() === "true",
    bridgeChatToMessages:
      env.BRIDGE_CHAT_TO_MESSAGES === undefined
        ? true
        : String(env.BRIDGE_CHAT_TO_MESSAGES).toLowerCase() === "true",
    stripChatParams:
      env.STRIP_UNSUPPORTED_CHAT_PARAMS === undefined
        ? true
        : String(env.STRIP_UNSUPPORTED_CHAT_PARAMS).toLowerCase() === "true",
    logger: (entry) => console.log(JSON.stringify(entry)),
  };
}

function extractClientToken(headers) {
  const auth = headers.authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match && match[1]) return match[1].trim();
  }
  const apiKey = headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey.trim()) {
    return apiKey.trim();
  }
  return null;
}

function authenticate(headers, tokens) {
  const presented = extractClientToken(headers);
  if (!presented) return null;
  const presentedDigest = sha256(presented);
  let matched = null;
  for (const token of tokens) {
    if (crypto.timingSafeEqual(presentedDigest, token.digest)) {
      matched = token;
    }
  }
  return matched;
}

function sanitizeHeaders(rawHeaders, extraDrop = []) {
  const drop = new Set([...HOP_BY_HOP_HEADERS, ...extraDrop]);
  const connection = rawHeaders.connection;
  if (typeof connection === "string") {
    for (const name of connection.split(",")) {
      const cleaned = name.trim().toLowerCase();
      if (cleaned) drop.add(cleaned);
    }
  }
  const result = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();
    if (value === undefined || drop.has(lower)) continue;
    result[lower] = value;
  }
  return result;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;

    req.on("data", (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        const err = new Error("Request body too large.");
        err.code = "PAYLOAD_TOO_LARGE";
        req.pause();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks, total));
    });

    req.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function getUtcDay(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function getClientIp(req, trustProxy) {
  if (trustProxy) {
    const fwd = req.headers["x-forwarded-for"];
    if (typeof fwd === "string" && fwd.trim()) {
      return fwd.split(",")[0].trim();
    }
  }
  return req.socket.remoteAddress || "unknown";
}

export function createGatewayServer(config) {
  const stateByLabel = new Map();
  const upstreamClient =
    config.upstreamUrl.protocol === "https:" ? https : http;
  const upstreamBasePath = config.upstreamUrl.pathname.replace(/\/$/, "");

  function getTokenState(label) {
    let state = stateByLabel.get(label);
    if (!state) {
      state = { timestamps: [], day: "", dayCount: 0, inflight: 0 };
      stateByLabel.set(label, state);
    }
    return state;
  }

  function logEvent(req, meta) {
    if (!config.logger) return;
    config.logger({
      ts: new Date().toISOString(),
      ip: getClientIp(req, config.trustProxy),
      method: req.method,
      ...meta,
    });
  }

  const server = http.createServer(async (req, res) => {
    const startedAt = Date.now();
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: "Invalid request URL." });
      return;
    }

    const { pathname, search } = parsedUrl;

    if (pathname === "/health" && (req.method === "GET" || req.method === "HEAD")) {
      if (req.method === "HEAD") {
        res.writeHead(200);
        res.end();
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    const allowedMethods = ALLOWED_ROUTES.get(pathname);
    if (!allowedMethods) {
      sendJson(res, 404, {
        type: "error",
        error: { type: "not_found_error", message: "Route not allowed." },
      });
      logEvent(req, { path: pathname, status: 404, ms: Date.now() - startedAt });
      return;
    }

    if (!allowedMethods.has(req.method || "")) {
      sendJson(
        res,
        405,
        {
          type: "error",
          error: { type: "invalid_request_error", message: "Method not allowed." },
        },
        { allow: [...allowedMethods].join(", ") }
      );
      logEvent(req, { path: pathname, status: 405, ms: Date.now() - startedAt });
      return;
    }

    const token = authenticate(req.headers, config.tokens);
    if (!token) {
      sendJson(
        res,
        401,
        {
          type: "error",
          error: {
            type: "authentication_error",
            message: "Missing or invalid gateway token.",
          },
        },
        { "www-authenticate": "Bearer" }
      );
      logEvent(req, {
        path: pathname,
        client: "unauthorized",
        status: 401,
        ms: Date.now() - startedAt,
      });
      return;
    }

    const now = Date.now();
    const state = getTokenState(token.label);

    if (config.rateLimitPerMin > 0) {
      const cutoff = now - 60_000;
      state.timestamps = state.timestamps.filter((t) => t > cutoff);
      if (state.timestamps.length >= config.rateLimitPerMin) {
        const retryAfterSec = Math.max(
          1,
          Math.ceil((state.timestamps[0] + 60_000 - now) / 1000)
        );
        sendJson(
          res,
          429,
          {
            type: "error",
            error: {
              type: "rate_limit_error",
              message: "Per-minute rate limit exceeded.",
            },
          },
          { "retry-after": String(retryAfterSec) }
        );
        logEvent(req, {
          path: pathname,
          client: token.label,
          status: 429,
          reason: "rate_limit",
          ms: Date.now() - startedAt,
        });
        return;
      }
    }

    const today = getUtcDay(now);
    if (state.day !== today) {
      state.day = today;
      state.dayCount = 0;
    }
    if (config.dailyLimitPerToken > 0 && state.dayCount >= config.dailyLimitPerToken) {
      sendJson(res, 429, {
        type: "error",
        error: {
          type: "rate_limit_error",
          message: "Daily request limit exceeded.",
        },
      });
      logEvent(req, {
        path: pathname,
        client: token.label,
        status: 429,
        reason: "daily_limit",
        ms: Date.now() - startedAt,
      });
      return;
    }

    if (config.maxInflightPerToken > 0 && state.inflight >= config.maxInflightPerToken) {
      sendJson(res, 429, {
        type: "error",
        error: {
          type: "rate_limit_error",
          message: "Too many concurrent requests for this token.",
        },
      });
      logEvent(req, {
        path: pathname,
        client: token.label,
        status: 429,
        reason: "concurrency_limit",
        ms: Date.now() - startedAt,
      });
      return;
    }

    state.timestamps.push(now);
    state.dayCount += 1;
    state.inflight += 1;

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      state.inflight = Math.max(0, state.inflight - 1);
    };

    let body = null;
    if (req.method === "POST") {
      try {
        body = await readRequestBody(req, config.maxBodyBytes);
      } catch (err) {
        release();
        if (err && err.code === "PAYLOAD_TOO_LARGE") {
          sendJson(
            res,
            413,
            {
              type: "error",
              error: {
                type: "request_too_large",
                message: "Request body exceeds gateway limit.",
              },
            },
            { connection: "close" }
          );
          res.once("finish", () => req.destroy());
          logEvent(req, {
            path: pathname,
            client: token.label,
            status: 413,
            ms: Date.now() - startedAt,
          });
        } else {
          if (!res.headersSent) {
            sendJson(res, 400, {
              type: "error",
              error: {
                type: "invalid_request_error",
                message: "Failed to read request body.",
              },
            });
          }
          logEvent(req, {
            path: pathname,
            client: token.label,
            status: 400,
            ms: Date.now() - startedAt,
          });
        }
        return;
      }
    }

    let upstreamPath = `${upstreamBasePath}${pathname}${search}`;
    let bridgeMeta = null;

    if (
      body !== null &&
      pathname === "/v1/chat/completions" &&
      config.bridgeChatToMessages !== false
    ) {
      try {
        const parsed = JSON.parse(body.toString("utf8"));
        const translated = openAiToAnthropicRequest(parsed);
        bridgeMeta = {
          model: parsed.model || "",
          stream: Boolean(parsed.stream),
          includeUsage: Boolean(parsed.stream_options?.include_usage),
        };
        body = Buffer.from(JSON.stringify(translated), "utf8");
        upstreamPath = `${upstreamBasePath}/v1/messages`;
      } catch {
        release();
        sendJson(res, 400, {
          error: {
            type: "invalid_request_error",
            message: "Invalid JSON body for /v1/chat/completions.",
          },
        });
        return;
      }
    } else if (
      body !== null &&
      pathname === "/v1/chat/completions" &&
      config.stripChatParams !== false
    ) {
      body = stripUnsupportedChatParams(body);
    }

    const forwardHeaders = sanitizeHeaders(req.headers, [
      "authorization",
      "x-api-key",
      "host",
      "content-length",
      "x-forwarded-for",
      "x-forwarded-proto",
      "x-forwarded-host",
    ]);
    forwardHeaders.authorization = `Bearer ${config.upstreamAuthToken}`;
    forwardHeaders["x-api-key"] = config.upstreamAuthToken;
    if (bridgeMeta) {
      forwardHeaders["content-type"] = "application/json";
      forwardHeaders["anthropic-version"] = "2023-06-01";
    }
    if (body !== null) {
      forwardHeaders["content-length"] = String(body.length);
    }

    const upstreamReq = upstreamClient.request(
      {
        protocol: config.upstreamUrl.protocol,
        hostname: config.upstreamUrl.hostname,
        port:
          config.upstreamUrl.port ||
          (config.upstreamUrl.protocol === "https:" ? 443 : 80),
        method: req.method,
        path: upstreamPath,
        headers: forwardHeaders,
        timeout: config.upstreamTimeoutMs,
      },
      (upstreamRes) => {
        const statusCode = upstreamRes.statusCode || 502;

        if (bridgeMeta && statusCode >= 200 && statusCode < 300) {
          if (bridgeMeta.stream) {
            res.writeHead(statusCode, {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache, no-transform",
              "x-accel-buffering": "no",
            });
            if (typeof res.flushHeaders === "function") {
              res.flushHeaders();
            }
            const streamTranslator = createAnthropicToOpenAiStream(
              bridgeMeta.model,
              bridgeMeta.includeUsage,
              (line) => {
                if (!res.writableEnded) res.write(line);
              }
            );
            upstreamRes.on("data", (chunk) => streamTranslator.push(chunk));
            upstreamRes.on("end", () => {
              release();
              streamTranslator.end();
              if (!res.writableEnded) res.end();
              logEvent(req, {
                path: pathname,
                client: token.label,
                status: statusCode,
                bridged: true,
                ms: Date.now() - startedAt,
              });
            });
            upstreamRes.on("error", () => {
              release();
              if (!res.writableEnded) res.end();
            });
            return;
          }

          const chunks = [];
          upstreamRes.on("data", (chunk) => chunks.push(chunk));
          upstreamRes.on("end", () => {
            release();
            try {
              const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              sendJson(
                res,
                statusCode,
                anthropicToOpenAiResponse(msg, bridgeMeta.model)
              );
            } catch {
              sendJson(res, 502, {
                error: {
                  type: "api_error",
                  message: "Invalid upstream response while bridging chat completion.",
                },
              });
            }
            logEvent(req, {
              path: pathname,
              client: token.label,
              status: statusCode,
              bridged: true,
              ms: Date.now() - startedAt,
            });
          });
          upstreamRes.on("error", () => {
            release();
            if (!res.writableEnded) res.end();
          });
          return;
        }

        const resHeaders = sanitizeHeaders(upstreamRes.headers);
        const contentType = String(resHeaders["content-type"] || "");
        if (contentType.includes("text/event-stream")) {
          resHeaders["cache-control"] = "no-cache, no-transform";
          resHeaders["x-accel-buffering"] = "no";
        }

        res.writeHead(statusCode, resHeaders);
        if (typeof res.flushHeaders === "function") {
          res.flushHeaders();
        }

        upstreamRes.on("error", () => {
          release();
          if (!res.writableEnded) res.end();
        });

        upstreamRes.on("end", () => {
          release();
          logEvent(req, {
            path: pathname,
            client: token.label,
            status: statusCode,
            ms: Date.now() - startedAt,
          });
        });

        upstreamRes.pipe(res);
      }
    );

    const onClientClose = () => {
      if (!res.writableEnded) {
        upstreamReq.destroy();
        release();
      }
    };
    res.on("close", onClientClose);

    upstreamReq.on("timeout", () => {
      upstreamReq.destroy(new Error("Upstream request timed out."));
    });

    upstreamReq.on("error", () => {
      release();
      if (!res.headersSent) {
        sendJson(res, 502, {
          type: "error",
          error: {
            type: "api_error",
            message: "Upstream proxy is unreachable or timed out.",
          },
        });
      } else if (!res.writableEnded) {
        res.end();
      }
      logEvent(req, {
        path: pathname,
        client: token.label,
        status: res.statusCode || 502,
        reason: "upstream_error",
        ms: Date.now() - startedAt,
      });
    });

    if (body !== null && body.length > 0) {
      upstreamReq.write(body);
    }
    upstreamReq.end();
  });

  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  return server;
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  loadDotEnv();
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    console.error(`Configuration error: ${err.message}`);
    process.exit(1);
  }

  const server = createGatewayServer(config);
  server.listen(config.port, config.host, () => {
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        event: "listening",
        url: `http://${config.host}:${config.port}`,
        upstream: config.upstreamUrl.origin,
        tokens: config.tokens.length,
      })
    );
  });

  const shutdown = (signal) => {
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        event: "shutdown",
        signal,
      })
    );
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
