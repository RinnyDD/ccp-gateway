import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { createGatewayServer, parseTokens } from "../server.mjs";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

describe("ccp-gateway", () => {
  let upstream;
  let upstreamUrl;
  let gateway;
  let gatewayUrl;
  let lastUpstreamHeaders = null;

  before(async () => {
    upstream = http.createServer((req, res) => {
      lastUpstreamHeaders = req.headers;

      if (req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "gpt-6-sol[1m]" }] }));
        return;
      }

      if (req.url?.startsWith("/v1/chat/completions")) {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl_1",
              echoKeys: Object.keys(parsed).sort(),
              choices: [{ message: { role: "assistant", content: "OK" } }],
            })
          );
        });
        return;
      }

      if (req.url?.startsWith("/v1/messages")) {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          if (body.includes('"stream":true')) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write("event: ping\ndata: {}\n\n");
            setTimeout(() => {
              res.write("event: message_stop\ndata: {}\n\n");
              res.end();
            }, 15);
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "msg_1", echo: JSON.parse(body || "{}") }));
        });
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    upstreamUrl = await listen(upstream);

    gateway = createGatewayServer({
      host: "127.0.0.1",
      port: 0,
      upstreamUrl: new URL(upstreamUrl),
      tokens: parseTokens("alice:secret-alice,bob:secret-bob"),
      rateLimitPerMin: 10,
      dailyLimitPerToken: 0,
      maxInflightPerToken: 2,
      maxBodyBytes: 1024,
      upstreamTimeoutMs: 5000,
      upstreamAuthToken: "unused",
      trustProxy: false,
      logger: null,
    });

    gatewayUrl = await listen(gateway);
  });

  after(() => {
    gateway?.close();
    upstream?.close();
  });

  it("allows unauthenticated /health check", async () => {
    const res = await fetch(`${gatewayUrl}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  });

  it("blocks monitor and unknown routes", async () => {
    const res = await fetch(`${gatewayUrl}/monitor`, {
      headers: { authorization: "Bearer secret-alice" },
    });
    assert.equal(res.status, 404);
  });

  it("rejects missing or invalid tokens", async () => {
    const missing = await fetch(`${gatewayUrl}/v1/models`);
    assert.equal(missing.status, 401);

    const wrong = await fetch(`${gatewayUrl}/v1/models`, {
      headers: { authorization: "Bearer wrong-token" },
    });
    assert.equal(wrong.status, 401);
  });

  it("forwards valid Bearer and x-api-key requests and strips client token", async () => {
    const res1 = await fetch(`${gatewayUrl}/v1/models`, {
      headers: { authorization: "Bearer secret-alice" },
    });
    assert.equal(res1.status, 200);
    assert.equal(lastUpstreamHeaders.authorization, "Bearer unused");
    assert.equal(lastUpstreamHeaders["x-api-key"], "unused");

    const res2 = await fetch(`${gatewayUrl}/v1/models`, {
      headers: { "x-api-key": "secret-bob" },
    });
    assert.equal(res2.status, 200);
  });

  it("streams SSE responses without buffering", async () => {
    const res = await fetch(`${gatewayUrl}/v1/messages?beta=true`, {
      method: "POST",
      headers: {
        authorization: "Bearer secret-alice",
        "content-type": "application/json",
      },
      body: JSON.stringify({ stream: true }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /text\/event-stream/);
    const text = await res.text();
    assert.match(text, /event: ping/);
    assert.match(text, /event: message_stop/);
  });

  it("forwards /v1/chat/completions and strips unsupported params for Cline", async () => {
    const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: "Bearer secret-alice",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-6-sol",
        max_tokens: 4096,
        temperature: 0,
        messages: [],
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.id, "chatcmpl_1");
    assert.deepEqual(data.echoKeys, ["messages", "model"]);
  });

  it("rejects oversized request bodies", async () => {
    const res = await fetch(`${gatewayUrl}/v1/messages`, {
      method: "POST",
      headers: {
        authorization: "Bearer secret-alice",
        "content-type": "application/json",
      },
      body: JSON.stringify({ padding: "x".repeat(2048) }),
    });
    assert.equal(res.status, 413);
  });

  it("rejects placeholder tokens", () => {
    assert.throws(() => parseTokens("friend:REPLACE_WITH_RANDOM_SECRET"));
    assert.throws(() => parseTokens(""));
  });

  it("enforces per-token rate limit", async () => {
    const limitedServer = createGatewayServer({
      host: "127.0.0.1",
      port: 0,
      upstreamUrl: new URL(upstreamUrl),
      tokens: parseTokens("tester:tok"),
      rateLimitPerMin: 2,
      dailyLimitPerToken: 0,
      maxInflightPerToken: 5,
      maxBodyBytes: 1024,
      upstreamTimeoutMs: 5000,
      upstreamAuthToken: "unused",
      trustProxy: false,
      logger: null,
    });
    const url = await listen(limitedServer);
    try {
      const r1 = await fetch(`${url}/v1/models`, { headers: { authorization: "Bearer tok" } });
      const r2 = await fetch(`${url}/v1/models`, { headers: { authorization: "Bearer tok" } });
      const r3 = await fetch(`${url}/v1/models`, { headers: { authorization: "Bearer tok" } });
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 429);
      assert.ok(r3.headers.get("retry-after"));
    } finally {
      limitedServer.close();
    }
  });
});
