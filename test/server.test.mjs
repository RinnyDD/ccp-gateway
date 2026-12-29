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
          const parsed = JSON.parse(body || "{}");
          if (parsed.stream) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            if (parsed.tools?.length) {
              res.write(
                `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_s1", model: parsed.model, usage: { input_tokens: 10 } } })}\n\n`
              );
              res.write(
                `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_1", name: parsed.tools[0].name, input: {} } })}\n\n`
              );
              res.write(
                `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"msg":"hi"}' } })}\n\n`
              );
              res.write(
                `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } })}\n\n`
              );
              res.write(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
              res.end();
              return;
            }
            res.write("event: ping\ndata: {}\n\n");
            setTimeout(() => {
              res.write("event: message_stop\ndata: {}\n\n");
              res.end();
            }, 15);
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "msg_1",
              model: parsed.model || "gpt-6-sol",
              role: "assistant",
              stop_reason: parsed.tools?.length ? "tool_use" : "end_turn",
              content: parsed.tools?.length
                ? [{ type: "tool_use", id: "call_1", name: parsed.tools[0].name, input: { msg: "hi" } }]
                : [{ type: "text", text: "OK" }],
              usage: { input_tokens: 12, output_tokens: 4 },
              echo: parsed,
            })
          );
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

  it("bridges /v1/chat/completions with tools and tool_choice to /v1/messages", async () => {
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
        tool_choice: "auto",
        tools: [
          {
            type: "function",
            function: {
              name: "ping",
              description: "Ping tool",
              parameters: { type: "object", properties: { msg: { type: "string" } } },
            },
          },
        ],
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.object, "chat.completion");
    assert.equal(data.choices[0].finish_reason, "tool_calls");
    assert.equal(data.choices[0].message.tool_calls[0].function.name, "ping");

    const streamRes = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: "Bearer secret-alice",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-6-sol",
        stream: true,
        stream_options: { include_usage: true },
        tool_choice: "auto",
        tools: [
          {
            type: "function",
            function: {
              name: "ping",
              description: "Ping tool",
              parameters: { type: "object", properties: { msg: { type: "string" } } },
            },
          },
        ],
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(streamRes.status, 200);
    const sse = await streamRes.text();
    assert.match(sse, /"tool_calls"/);
    assert.match(sse, /"finish_reason":"tool_calls"/);
    assert.match(sse, /data: \[DONE\]/);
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
