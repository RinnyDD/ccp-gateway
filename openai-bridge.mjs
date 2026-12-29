// Minimal zero-dependency bridge: OpenAI Chat Completions <-> Anthropic Messages API.
// Lets clients like Cline / Roo Code / Continue use claude-code-proxy's full tool-use
// support on /v1/messages without hitting /v1/chat/completions parameter rejections.

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && part.type === "text" && typeof part.text === "string") {
        return part.text;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function toAnthropicContentBlocks(content) {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const part of content) {
    if (typeof part === "string") {
      if (part) blocks.push({ type: "text", text: part });
      continue;
    }
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") {
      blocks.push({ type: "text", text: part.text });
    } else if (part.type === "image_url" && part.image_url?.url) {
      const match = /^data:([^;]+);base64,(.+)$/.exec(part.image_url.url);
      if (match) {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: match[1],
            data: match[2],
          },
        });
      }
    }
  }
  return blocks;
}

function safeJsonParse(str, fallback = {}) {
  if (typeof str !== "string") return fallback;
  try {
    const parsed = JSON.parse(str);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function openAiToAnthropicRequest(reqBody) {
  const systemParts = [];
  const messages = [];

  for (const msg of Array.isArray(reqBody.messages) ? reqBody.messages : []) {
    if (!msg || typeof msg !== "object") continue;
    const role = msg.role;

    if (role === "system" || role === "developer") {
      const text = textFromContent(msg.content);
      if (text) systemParts.push({ type: "text", text });
      continue;
    }

    if (role === "tool") {
      const resultBlock = {
        type: "tool_result",
        tool_use_id: msg.tool_call_id || "tool_call",
        content: textFromContent(msg.content),
      };
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        prev.content.push(resultBlock);
      } else {
        messages.push({ role: "user", content: [resultBlock] });
      }
      continue;
    }

    if (role === "assistant") {
      const blocks = toAnthropicContentBlocks(msg.content);
      if (Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          if (!call?.function?.name) continue;
          blocks.push({
            type: "tool_use",
            id: call.id || `call_${Math.random().toString(36).slice(2, 10)}`,
            name: call.function.name,
            input: safeJsonParse(call.function.arguments, {}),
          });
        }
      }
      if (blocks.length > 0) {
        const prev = messages[messages.length - 1];
        if (prev && prev.role === "assistant") {
          prev.content.push(...blocks);
        } else {
          messages.push({ role: "assistant", content: blocks });
        }
      }
      continue;
    }

    // user (default)
    const blocks = toAnthropicContentBlocks(msg.content);
    if (blocks.length === 0) blocks.push({ type: "text", text: "" });
    const prev = messages[messages.length - 1];
    if (prev && prev.role === "user") {
      prev.content.push(...blocks);
    } else {
      messages.push({ role: "user", content: blocks });
    }
  }

  const out = {
    model: reqBody.model,
    max_tokens:
      Number.isInteger(reqBody.max_completion_tokens) && reqBody.max_completion_tokens > 0
        ? reqBody.max_completion_tokens
        : Number.isInteger(reqBody.max_tokens) && reqBody.max_tokens > 0
          ? reqBody.max_tokens
          : 16384,
    messages,
    stream: Boolean(reqBody.stream),
  };

  if (systemParts.length > 0) {
    out.system = systemParts;
  }

  const choice = reqBody.tool_choice;
  const rawTools = Array.isArray(reqBody.tools) ? reqBody.tools : [];
  if (rawTools.length > 0 && choice !== "none") {
    const tools = rawTools
      .filter((t) => t?.type === "function" && t.function?.name)
      .map((t) => ({
        name: t.function.name,
        description: t.function.description || "",
        input_schema:
          t.function.parameters && typeof t.function.parameters === "object"
            ? t.function.parameters
            : { type: "object", properties: {} },
      }));

    if (tools.length > 0) {
      out.tools = tools;
      if (choice === "auto" || choice === undefined) {
        out.tool_choice = { type: "auto" };
      } else if (choice === "required") {
        out.tool_choice = { type: "any" };
      } else if (choice && typeof choice === "object" && choice.function?.name) {
        out.tool_choice = { type: "tool", name: choice.function.name };
      }
    }
  }

  return out;
}

function mapStopReason(stopReason) {
  switch (stopReason) {
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
      return "length";
    default:
      return "stop";
  }
}

export function anthropicToOpenAiResponse(msg, fallbackModel) {
  const textParts = [];
  const toolCalls = [];

  for (const block of Array.isArray(msg?.content) ? msg.content : []) {
    if (block?.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (block?.type === "tool_use") {
      toolCalls.push({
        id: block.id || `call_${toolCalls.length}`,
        type: "function",
        function: {
          name: block.name || "",
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }

  const message = {
    role: "assistant",
    content: textParts.length > 0 ? textParts.join("") : toolCalls.length > 0 ? null : "",
  };
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  const inputTokens = msg?.usage?.input_tokens ?? 0;
  const outputTokens = msg?.usage?.output_tokens ?? 0;

  return {
    id: msg?.id || `chatcmpl_${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: msg?.model || fallbackModel || "",
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapStopReason(msg?.stop_reason),
      },
    ],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    },
  };
}

export function createAnthropicToOpenAiStream(fallbackModel, includeUsage, writeFn) {
  let buffer = "";
  let id = `chatcmpl_${Date.now()}`;
  let model = fallbackModel || "";
  const created = Math.floor(Date.now() / 1000);
  let sentRole = false;
  let toolIndex = -1;
  const blockToToolIndex = new Map();
  let inputTokens = 0;
  let outputTokens = 0;
  let finished = false;

  const emitChunk = (delta, finishReason = null, usage = null) => {
    const chunk = {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    };
    if (usage) chunk.usage = usage;
    writeFn(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  const handleEvent = (dataRaw) => {
    if (!dataRaw || dataRaw === "[DONE]") return;
    let evt;
    try {
      evt = JSON.parse(dataRaw);
    } catch {
      return;
    }

    if (evt.type === "message_start" && evt.message) {
      if (evt.message.id) id = evt.message.id;
      if (evt.message.model) model = evt.message.model;
      inputTokens = evt.message.usage?.input_tokens ?? inputTokens;
      if (!sentRole) {
        sentRole = true;
        emitChunk({ role: "assistant", content: "" });
      }
      return;
    }

    if (evt.type === "content_block_start" && evt.content_block) {
      if (evt.content_block.type === "tool_use") {
        if (!sentRole) {
          sentRole = true;
          emitChunk({ role: "assistant" });
        }
        toolIndex += 1;
        blockToToolIndex.set(evt.index, toolIndex);
        emitChunk({
          tool_calls: [
            {
              index: toolIndex,
              id: evt.content_block.id || `call_${toolIndex}`,
              type: "function",
              function: {
                name: evt.content_block.name || "",
                arguments: "",
              },
            },
          ],
        });
      }
      return;
    }

    if (evt.type === "content_block_delta" && evt.delta) {
      if (evt.delta.type === "text_delta" && typeof evt.delta.text === "string") {
        if (!sentRole) {
          sentRole = true;
          emitChunk({ role: "assistant" });
        }
        emitChunk({ content: evt.delta.text });
      } else if (
        evt.delta.type === "input_json_delta" &&
        typeof evt.delta.partial_json === "string"
      ) {
        const idx = blockToToolIndex.get(evt.index) ?? Math.max(0, toolIndex);
        emitChunk({
          tool_calls: [
            {
              index: idx,
              function: { arguments: evt.delta.partial_json },
            },
          ],
        });
      }
      return;
    }

    if (evt.type === "message_delta") {
      outputTokens = evt.usage?.output_tokens ?? outputTokens;
      if (evt.delta?.stop_reason && !finished) {
        finished = true;
        emitChunk({}, mapStopReason(evt.delta.stop_reason));
      }
      return;
    }

    if (evt.type === "message_stop") {
      if (!finished) {
        finished = true;
        emitChunk({}, toolIndex >= 0 ? "tool_calls" : "stop");
      }
      if (includeUsage) {
        const usageChunk = {
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [],
          usage: {
            prompt_tokens: inputTokens,
            completion_tokens: outputTokens,
            total_tokens: inputTokens + outputTokens,
          },
        };
        writeFn(`data: ${JSON.stringify(usageChunk)}\n\n`);
      }
      writeFn("data: [DONE]\n\n");
    }
  };

  return {
    push(chunk) {
      buffer += chunk.toString("utf8");
      let sepIndex;
      while ((sepIndex = buffer.indexOf("\n\n")) !== -1) {
        const rawBlock = buffer.slice(0, sepIndex);
        buffer = buffer.slice(sepIndex + 2);
        const dataLines = rawBlock
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart());
        if (dataLines.length > 0) {
          handleEvent(dataLines.join("\n"));
        }
      }
    },
    end() {
      if (buffer.trim()) {
        const dataLines = buffer
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart());
        if (dataLines.length > 0) {
          handleEvent(dataLines.join("\n"));
        }
        buffer = "";
      }
      if (!finished) {
        finished = true;
        emitChunk({}, toolIndex >= 0 ? "tool_calls" : "stop");
        writeFn("data: [DONE]\n\n");
      }
    },
  };
}
