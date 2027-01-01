'use strict';

/**
 * WorkDaddy 本地模型网关
 *
 * 在 127.0.0.1 上提供一个本地 API，把请求按 WorkBuddy 官方云端接口的格式
 * （POST {apiHost}/v2/chat/completions，OpenAI 风格的 SSE 流）转发，并使用
 * WorkDaddy 当前登录账号的 access token。鉴权、限流、排队、计费与风控均在
 * WorkBuddy 官方云端完成。
 *
 * 对外协议：
 *   - OpenAI 兼容：GET /v1/models、POST /v1/chat/completions
 *   - Anthropic 兼容（供 Claude Code）：POST /v1/messages、POST /v1/messages/count_tokens
 *   - OpenAI Responses（供 Codex）：POST /v1/responses
 *
 * 设计要点：
 *   - 只监听 127.0.0.1，所有 /v1/* 请求都需要本地 API Key；
 *   - 上游只支持 stream=true，故非流式请求由本模块聚合后返回；
 *   - 只记录请求元数据（模型、耗时、状态、token 用量），不记录 prompt 与密钥。
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

const GATEWAY_HOST = '127.0.0.1';
const DEFAULT_PORT = 17321;
const PORT_FALLBACK_RANGE = 12;
const CONFIG_FILE_NAME = 'model-gateway.json';
const DEFAULT_UPSTREAM_MODEL = 'deepseek-v4.1-flash';
const DEFAULT_CLIENT_VERSION = '5.14.2';
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_OUTPUT_TOKENS = 16384;
const MAX_RECENT_REQUESTS = 50;
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

function clampMaxTokens(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(MAX_OUTPUT_TOKENS, Math.max(1, Math.floor(n)));
}

// Upstream /v2/chat/completions accepts `reasoning_effort` (low / high / max)
// and only enables thinking when it is sent. Map common client spellings onto
// those three levels; return '' when thinking should stay disabled.
// WorkBuddy's /v2/chat/completions rejects messages with role=developer
// (upstream answers 400 code 11128 "Illegal API invocation from an unapproved
// channel"). Clients such as pi-ai / Harness use developer for system
// instructions on reasoning models, so normalize them to system before sending.
function normalizeChatMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((m) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return m;
    return m.role === 'developer' ? Object.assign({}, m, { role: 'system' }) : m;
  });
}

function normalizeUpstreamEffort(value) {
  const s = String(value == null ? '' : value).trim().toLowerCase();
  if (!s) return '';
  if (s === 'none' || s === 'off' || s === 'disabled') return '';
  if (s === 'minimal' || s === 'low') return 'low';
  if (s === 'medium' || s === 'high' || s === 'auto') return 'high';
  if (s === 'xhigh' || s === 'max' || s === 'ultra') return 'max';
  return '';
}

// Anthropic's extended thinking uses a token budget; map it to low/high/max.
function effortFromAnthropicThinking(thinking) {
  if (!thinking || typeof thinking !== 'object') return '';
  if (thinking.type === 'disabled' || thinking.type === 'none') return '';
  if (thinking.type === 'adaptive') return 'high';
  if (thinking.type !== 'enabled' && thinking.type !== undefined) return '';
  const budget = Number(thinking.budget_tokens);
  if (Number.isFinite(budget) && budget > 0) {
    if (budget <= 2048) return 'low';
    if (budget <= 8192) return 'high';
    return 'max';
  }
  return thinking.type === 'enabled' ? 'high' : '';
}

function httpError(status, message, type) {
  const err = new Error(message);
  err.status = status;
  err.errorType = type || 'api_error';
  return err;
}

function newApiKey() {
  return 'wd-' + crypto.randomBytes(24).toString('hex');
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function normalizeUsage(u) {
  const prompt = Number(u && (u.prompt_tokens !== undefined ? u.prompt_tokens : u.input_tokens));
  const completion = Number(u && (u.completion_tokens !== undefined ? u.completion_tokens : u.output_tokens));
  const total = Number(u && u.total_tokens);
  return {
    prompt_tokens: Number.isFinite(prompt) ? prompt : 0,
    completion_tokens: Number.isFinite(completion) ? completion : 0,
    total_tokens: Number.isFinite(total) ? total : (Number.isFinite(prompt) ? prompt : 0) + (Number.isFinite(completion) ? completion : 0),
  };
}

/* ================= 协议转换：Anthropic → OpenAI chat ================= */

function imageSourceToUrl(source) {
  if (!source || typeof source !== 'object') return '';
  if (source.type === 'base64' && source.data) {
    return 'data:' + (source.media_type || 'image/png') + ';base64,' + source.data;
  }
  if (source.type === 'url' && source.url) return String(source.url);
  return '';
}

function toolResultToString(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') { parts.push(block); continue; }
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'json' && block.json !== undefined) parts.push(JSON.stringify(block.json));
    else if (typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function convertAnthropicTools(tools) {
  const out = [];
  const seen = new Set();
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name) continue;
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    const fn = {
      name: tool.name,
      parameters: tool.input_schema && typeof tool.input_schema === 'object'
        ? tool.input_schema
        : { type: 'object', properties: {} },
    };
    if (typeof tool.description === 'string' && tool.description) fn.description = tool.description;
    out.push({ type: 'function', function: fn });
  }
  return out;
}

function convertAnthropicToolChoice(toolChoice) {
  if (typeof toolChoice === 'string') {
    return ['auto', 'required', 'none'].includes(toolChoice) ? toolChoice : undefined;
  }
  if (!toolChoice || typeof toolChoice !== 'object') return undefined;
  if (toolChoice.type === 'auto') return 'auto';
  if (toolChoice.type === 'any') return 'required';
  if (toolChoice.type === 'none') return 'none';
  if (toolChoice.type === 'tool' && toolChoice.name) {
    return { type: 'function', function: { name: String(toolChoice.name) } };
  }
  return undefined;
}

function anthropicToChatRequest(body, ctx = {}) {
  const defaultModel = ctx.defaultModel || DEFAULT_UPSTREAM_MODEL;
  const requestedModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : defaultModel;
  const upstreamModel = ctx.upstreamModel || requestedModel;
  const messages = [];

  let systemText = '';
  if (typeof body.system === 'string') systemText = body.system;
  else if (Array.isArray(body.system)) {
    systemText = body.system.map((b) => (b && typeof b.text === 'string' ? b.text : '')).filter(Boolean).join('\n\n');
  }
  if (systemText.trim()) messages.push({ role: 'system', content: systemText });

  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    const content = msg.content;
    if (typeof content === 'string') {
      if (content) messages.push({ role, content });
      continue;
    }
    if (!Array.isArray(content)) continue;

    if (role === 'assistant') {
      let text = '';
      const toolCalls = [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          text += block.text;
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: typeof block.id === 'string' && block.id ? block.id : 'toolu_' + crypto.randomBytes(8).toString('hex'),
            type: 'function',
            function: {
              name: typeof block.name === 'string' ? block.name : '',
              arguments: JSON.stringify(block.input === undefined ? {} : block.input),
            },
          });
        }
      }
      if (!text && !toolCalls.length) continue;
      const out = { role: 'assistant', content: text || null };
      if (toolCalls.length) out.tool_calls = toolCalls;
      messages.push(out);
      continue;
    }

    const parts = [];
    const toolResults = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        if (block.text) parts.push({ type: 'text', text: block.text });
      } else if (block.type === 'tool_result') {
        toolResults.push({
          role: 'tool',
          tool_call_id: typeof block.tool_use_id === 'string' ? block.tool_use_id : '',
          content: toolResultToString(block.content),
        });
      } else if (block.type === 'image' && block.source) {
        const url = imageSourceToUrl(block.source);
        if (url) parts.push({ type: 'image_url', image_url: { url } });
      }
    }
    for (const tr of toolResults) messages.push(tr);
    if (parts.length) {
      const onlyText = parts.every((p) => p.type === 'text');
      messages.push({ role: 'user', content: onlyText ? parts.map((p) => p.text).join('\n') : parts });
    }
  }

  const tools = convertAnthropicTools(body.tools);
  const toolChoice = convertAnthropicToolChoice(body.tool_choice);
  const chatBody = { model: upstreamModel, messages, stream: true };
  if (tools.length) {
    chatBody.tools = tools;
    if (toolChoice !== undefined) chatBody.tool_choice = toolChoice;
  }
  chatBody.max_tokens = clampMaxTokens(body.max_tokens, 8192);
  if (Number.isFinite(Number(body.temperature))) chatBody.temperature = Number(body.temperature);
  if (Number.isFinite(Number(body.top_p))) chatBody.top_p = Number(body.top_p);
  if (Array.isArray(body.stop_sequences)) {
    const stop = body.stop_sequences.filter((s) => typeof s === 'string' && s).slice(0, 8);
    if (stop.length) chatBody.stop = stop;
  }
  const effort = effortFromAnthropicThinking(body.thinking);
  if (effort) chatBody.reasoning_effort = effort;
  return { chatBody, upstreamModel, echoModel: requestedModel, stream: body.stream === true };
}

/* ================= 协议转换：Anthropic SSE（从 OpenAI chat chunk） ================= */

function createAnthropicTranslator(opts) {
  const write = opts.write;
  const model = opts.model || '';
  const messageId = opts.id || ('msg_' + crypto.randomBytes(12).toString('hex'));
  let blockCount = 0;
  let currentText = null;
  const toolBlocks = new Map();
  let finishReason = null;
  let usage = { input_tokens: 0, output_tokens: 0 };
  let started = false;
  let finished = false;
  let sawTool = false;

  function emit(name, payload) { write(name, payload); }

  function start() {
    if (started) return;
    started = true;
    emit('message_start', {
      type: 'message_start',
      message: {
        id: messageId, type: 'message', role: 'assistant', model,
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  function closeText() {
    if (!currentText) return;
    emit('content_block_stop', { type: 'content_block_stop', index: currentText.index });
    currentText = null;
  }

  function handleToolCall(tc) {
    const key = Number.isInteger(tc.index) ? tc.index : 0;
    const args = tc.function && typeof tc.function.arguments === 'string' ? tc.function.arguments : '';
    let block = toolBlocks.get(key);
    if (!block) {
      const name = tc.function && typeof tc.function.name === 'string' ? tc.function.name : '';
      if (!name && !args && !tc.id) return;
      closeText();
      block = {
        index: blockCount++,
        id: typeof tc.id === 'string' && tc.id ? tc.id : ('toolu_' + crypto.randomBytes(10).toString('hex')),
        name,
      };
      toolBlocks.set(key, block);
      sawTool = true;
      emit('content_block_start', {
        type: 'content_block_start', index: block.index,
        content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
      });
      if (args) {
        emit('content_block_delta', {
          type: 'content_block_delta', index: block.index,
          delta: { type: 'input_json_delta', partial_json: args },
        });
      }
      return;
    }
    if (args) {
      emit('content_block_delta', {
        type: 'content_block_delta', index: block.index,
        delta: { type: 'input_json_delta', partial_json: args },
      });
    }
  }

  function onChunk(chunk) {
    if (!chunk || typeof chunk !== 'object') return;
    if (!started) start();
    if (chunk.usage) {
      const u = normalizeUsage(chunk.usage);
      usage = { input_tokens: u.prompt_tokens, output_tokens: u.completion_tokens };
    }
    const choice = chunk.choices && chunk.choices[0];
    if (!choice) return;
    const delta = choice.delta || {};
    if (typeof delta.content === 'string' && delta.content) {
      if (!currentText) {
        currentText = { index: blockCount++ };
        emit('content_block_start', {
          type: 'content_block_start', index: currentText.index,
          content_block: { type: 'text', text: '' },
        });
      }
      emit('content_block_delta', {
        type: 'content_block_delta', index: currentText.index,
        delta: { type: 'text_delta', text: delta.content },
      });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) if (tc && typeof tc === 'object') handleToolCall(tc);
    }
    if (choice.finish_reason) finishReason = String(choice.finish_reason);
  }

  function finish() {
    if (finished) return;
    finished = true;
    if (!started) start();
    closeText();
    const blocks = Array.from(toolBlocks.values()).sort((a, b) => a.index - b.index);
    for (const block of blocks) {
      emit('content_block_stop', { type: 'content_block_stop', index: block.index });
    }
    let stopReason = 'end_turn';
    if (sawTool || finishReason === 'tool_calls') stopReason = 'tool_use';
    else if (finishReason === 'length') stopReason = 'max_tokens';
    emit('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: usage.output_tokens, input_tokens: usage.input_tokens },
    });
    emit('message_stop', { type: 'message_stop' });
  }

  function fail(message) {
    if (finished) return;
    finished = true;
    if (!started) start();
    emit('error', { type: 'error', error: { type: 'api_error', message: String(message || 'upstream error') } });
  }

  return { start, onChunk, finish, fail, getUsage: () => ({ ...usage }) };
}

/* ================= OpenAI chat 聚合（非流式用） ================= */

function createChatAggregator() {
  let id = '';
  let created = 0;
  let model = '';
  let role = 'assistant';
  let content = '';
  let reasoning = '';
  const tools = new Map();
  let finishReason = null;
  let usage = null;

  function onChunk(chunk) {
    if (!chunk || typeof chunk !== 'object') return;
    if (typeof chunk.id === 'string' && chunk.id) id = chunk.id;
    if (chunk.created) created = Number(chunk.created) || created;
    if (typeof chunk.model === 'string' && chunk.model) model = chunk.model;
    if (chunk.usage) usage = normalizeUsage(chunk.usage);
    const choice = chunk.choices && chunk.choices[0];
    if (!choice) return;
    const delta = choice.delta || {};
    if (delta.role) role = delta.role;
    if (typeof delta.content === 'string') content += delta.content;
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const key = Number.isInteger(tc.index) ? tc.index : 0;
        let item = tools.get(key);
        if (!item) {
          item = { id: '', type: 'function', function: { name: '', arguments: '' } };
          tools.set(key, item);
        }
        if (typeof tc.id === 'string' && tc.id && !item.id) item.id = tc.id;
        if (tc.function) {
          if (typeof tc.function.name === 'string' && tc.function.name && !item.function.name) item.function.name = tc.function.name;
          if (typeof tc.function.arguments === 'string') item.function.arguments += tc.function.arguments;
        }
      }
    }
    if (choice.finish_reason) finishReason = String(choice.finish_reason);
  }

  function result() {
    const toolCalls = Array.from(tools.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, value]) => value)
      .filter((t) => t.id || t.function.name);
    const message = { role: role || 'assistant', content: content || (toolCalls.length ? null : '') };
    if (reasoning) message.reasoning_content = reasoning;
    if (toolCalls.length) message.tool_calls = toolCalls;
    return {
      id: id || ('chatcmpl-' + crypto.randomBytes(8).toString('hex')),
      object: 'chat.completion',
      created: created || nowSeconds(),
      model,
      choices: [{
        index: 0,
        message,
        finish_reason: finishReason || (toolCalls.length ? 'tool_calls' : 'stop'),
      }],
      usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
  }

  return { onChunk, result, getUsage: () => usage };
}

function chatCompletionToAnthropicMessage(completion, echoModel) {
  const choice = (completion.choices && completion.choices[0]) || {};
  const msg = choice.message || {};
  const content = [];
  if (typeof msg.content === 'string' && msg.content) content.push({ type: 'text', text: msg.content });
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  for (const tc of toolCalls) {
    let input = {};
    try { input = tc.function && tc.function.arguments ? JSON.parse(tc.function.arguments) : {}; } catch (_) { input = {}; }
    if (!input || typeof input !== 'object' || Array.isArray(input)) input = {};
    content.push({
      type: 'tool_use',
      id: tc.id || ('toolu_' + crypto.randomBytes(10).toString('hex')),
      name: (tc.function && tc.function.name) || '',
      input,
    });
  }
  let stopReason = 'end_turn';
  if (toolCalls.length || choice.finish_reason === 'tool_calls') stopReason = 'tool_use';
  else if (choice.finish_reason === 'length') stopReason = 'max_tokens';
  const usage = normalizeUsage(completion.usage || {});
  return {
    id: 'msg_' + crypto.randomBytes(12).toString('hex'),
    type: 'message',
    role: 'assistant',
    model: echoModel || completion.model || '',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens },
  };
}

/* ================= 协议转换：OpenAI Responses ↔ chat ================= */

function outputToText(output) {
  if (typeof output === 'string') return output;
  if (output == null) return '';
  if (Array.isArray(output)) {
    return output.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
      if (part && typeof part === 'object' && part.type === 'input_text' && typeof part.text === 'string') return part.text;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (typeof output === 'object' && typeof output.text === 'string') return output.text;
  return JSON.stringify(output);
}

function parseResponsesContent(content) {
  if (typeof content === 'string') return { text: content, parts: [], hasImage: false };
  const texts = [];
  const parts = [];
  let hasImage = false;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') { texts.push(part); continue; }
      if (!part || typeof part !== 'object') continue;
      if (typeof part.text === 'string') {
        texts.push(part.text);
        if (part.type !== 'input_image') parts.push({ type: 'text', text: part.text });
      } else if (part.type === 'input_image' && part.image_url) {
        hasImage = true;
        const url = typeof part.image_url === 'string' ? part.image_url : (part.image_url.url || '');
        if (url) parts.push({ type: 'image_url', image_url: { url } });
      }
    }
  } else if (content && typeof content === 'object' && typeof content.text === 'string') {
    texts.push(content.text);
  }
  return { text: texts.join('\n'), parts: hasImage ? parts : [], hasImage };
}

function convertResponsesTools(tools) {
  const out = [];
  const customTools = new Set();
  const seen = new Set();
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!tool || typeof tool !== 'object') continue;
    const name = typeof tool.name === 'string' ? tool.name : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    if (tool.type === 'custom') {
      customTools.add(name);
      out.push({
        type: 'function',
        function: {
          name,
          description: typeof tool.description === 'string' ? tool.description : '',
          parameters: {
            type: 'object',
            properties: { input: { type: 'string', description: 'Raw tool input' } },
            required: ['input'],
          },
        },
      });
    } else if (tool.type === 'function' || !tool.type) {
      const fn = { name, parameters: tool.parameters && typeof tool.parameters === 'object' ? tool.parameters : { type: 'object', properties: {} } };
      if (typeof tool.description === 'string' && tool.description) fn.description = tool.description;
      out.push({ type: 'function', function: fn });
    }
  }
  return { tools: out, customTools };
}

function convertResponsesToolChoice(toolChoice) {
  if (typeof toolChoice === 'string' && ['auto', 'none', 'required'].includes(toolChoice)) return toolChoice;
  if (!toolChoice || typeof toolChoice !== 'object') return undefined;
  if (toolChoice.type === 'function' && toolChoice.name) {
    return { type: 'function', function: { name: String(toolChoice.name) } };
  }
  if (toolChoice.type === 'allowed_tools') return toolChoice.mode === 'required' ? 'required' : 'auto';
  return undefined;
}

function responsesToChatRequest(body, ctx = {}) {
  const defaultModel = ctx.defaultModel || DEFAULT_UPSTREAM_MODEL;
  const requestedModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : defaultModel;
  const upstreamModel = ctx.upstreamModel || requestedModel;
  const messages = [];

  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    messages.push({ role: 'system', content: body.instructions });
  }

  const pushAssistantToolCall = (call) => {
    const last = messages[messages.length - 1];
    if (last && last.role === 'assistant') {
      if (!Array.isArray(last.tool_calls)) last.tool_calls = [];
      last.tool_calls.push(call);
      if (last.content === '') last.content = null;
      return;
    }
    messages.push({ role: 'assistant', content: null, tool_calls: [call] });
  };

  const input = body.input;
  const items = typeof input === 'string'
    ? [{ type: 'message', role: 'user', content: input }]
    : (Array.isArray(input) ? input : []);

  for (const item of items) {
    if (typeof item === 'string') { messages.push({ role: 'user', content: item }); continue; }
    if (!item || typeof item !== 'object') continue;
    const type = typeof item.type === 'string' ? item.type : '';
    if (type === 'message' || (!type && item.role)) {
      const roleRaw = String(item.role || 'user');
      const parsed = parseResponsesContent(item.content);
      if (!parsed.text && !parsed.parts.length) continue;
      if (roleRaw === 'assistant') {
        const last = messages[messages.length - 1];
        if (last && last.role === 'assistant' && !last.tool_calls) {
          last.content = (typeof last.content === 'string' ? last.content : '') + parsed.text;
        } else {
          messages.push({ role: 'assistant', content: parsed.parts.length ? parsed.parts : parsed.text });
        }
      } else if (roleRaw === 'system' || roleRaw === 'developer') {
        messages.push({ role: 'system', content: parsed.text || outputToText(parsed.parts) });
      } else {
        messages.push({ role: 'user', content: parsed.parts.length ? parsed.parts : parsed.text });
      }
      continue;
    }
    if (type === 'function_call') {
      pushAssistantToolCall({
        id: String(item.call_id || item.id || ('call_' + crypto.randomBytes(8).toString('hex'))),
        type: 'function',
        function: {
          name: String(item.name || ''),
          arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}),
        },
      });
      continue;
    }
    if (type === 'custom_tool_call') {
      const rawInput = typeof item.input === 'string' ? item.input : String(item.input == null ? '' : item.input);
      pushAssistantToolCall({
        id: String(item.call_id || item.id || ('call_' + crypto.randomBytes(8).toString('hex'))),
        type: 'function',
        function: { name: String(item.name || ''), arguments: JSON.stringify({ input: rawInput }) },
      });
      continue;
    }
    if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      messages.push({
        role: 'tool',
        tool_call_id: String(item.call_id || ''),
        content: outputToText(item.output),
      });
      continue;
    }
    // reasoning、local_shell_call 等类型忽略。
  }

  const convertedTools = convertResponsesTools(body.tools);
  const toolChoice = convertResponsesToolChoice(body.tool_choice);
  const chatBody = {
    model: upstreamModel,
    messages,
    stream: true,
    max_tokens: clampMaxTokens(body.max_output_tokens, 8192),
  };
  if (convertedTools.tools.length) {
    chatBody.tools = convertedTools.tools;
    if (toolChoice !== undefined) chatBody.tool_choice = toolChoice;
  }
  if (Number.isFinite(Number(body.temperature))) chatBody.temperature = Number(body.temperature);
  if (Number.isFinite(Number(body.top_p))) chatBody.top_p = Number(body.top_p);
  const effort = normalizeUpstreamEffort(body.reasoning && body.reasoning.effort);
  if (effort) chatBody.reasoning_effort = effort;
  return {
    chatBody,
    upstreamModel,
    echoModel: requestedModel,
    stream: body.stream === true,
    customTools: convertedTools.customTools,
  };
}

function createResponsesTranslator(opts) {
  const write = opts.write;
  const responseId = 'resp_' + crypto.randomBytes(12).toString('hex');
  const createdAt = nowSeconds();
  const customTools = opts.customTools instanceof Set ? opts.customTools : new Set();
  const model = opts.model || '';
  let nextOutputIndex = 0;
  const outputItems = [];
  let message = null;
  const toolByKey = new Map();
  let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let started = false;
  let finished = false;

  function emit(name, payload) { write(name, payload); }

  function start() {
    if (started) return;
    started = true;
    emit('response.created', {
      type: 'response.created',
      response: {
        id: responseId, object: 'response', created_at: createdAt,
        status: 'in_progress', model, output: [], usage: null,
      },
    });
  }

  function openMessage() {
    if (message && !message.closed) return message;
    const item = {
      id: 'msg_' + crypto.randomBytes(12).toString('hex'),
      outputIndex: nextOutputIndex++,
      text: '', closed: false,
    };
    emit('response.output_item.added', {
      type: 'response.output_item.added',
      output_index: item.outputIndex,
      item: { id: item.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
    });
    emit('response.content_part.added', {
      type: 'response.content_part.added',
      item_id: item.id, output_index: item.outputIndex, content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
    message = item;
    return item;
  }

  function closeMessage() {
    if (!message || message.closed) return;
    const item = message;
    item.closed = true;
    emit('response.output_text.done', {
      type: 'response.output_text.done',
      item_id: item.id, output_index: item.outputIndex, content_index: 0, text: item.text,
    });
    emit('response.content_part.done', {
      type: 'response.content_part.done',
      item_id: item.id, output_index: item.outputIndex, content_index: 0,
      part: { type: 'output_text', text: item.text, annotations: [] },
    });
    const finalItem = {
      id: item.id, type: 'message', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: item.text, annotations: [] }],
    };
    emit('response.output_item.done', {
      type: 'response.output_item.done',
      output_index: item.outputIndex, item: finalItem,
    });
    outputItems.push(finalItem);
  }

  function openTool(key, tc) {
    let item = toolByKey.get(key);
    if (item) return item;
    if (message && !message.closed) closeMessage();
    const name = (tc.function && typeof tc.function.name === 'string' && tc.function.name) || '';
    const custom = customTools.has(name);
    item = {
      id: (custom ? 'ctc_' : 'fc_') + crypto.randomBytes(10).toString('hex'),
      outputIndex: nextOutputIndex++,
      callId: typeof tc.id === 'string' && tc.id ? tc.id : ('call_' + crypto.randomBytes(8).toString('hex')),
      name, custom, args: '', closed: false,
    };
    const added = custom
      ? { id: item.id, type: 'custom_tool_call', status: 'in_progress', call_id: item.callId, name: item.name, input: '' }
      : { id: item.id, type: 'function_call', status: 'in_progress', call_id: item.callId, name: item.name, arguments: '' };
    emit('response.output_item.added', {
      type: 'response.output_item.added',
      output_index: item.outputIndex, item: added,
    });
    toolByKey.set(key, item);
    return item;
  }

  function closeTool(item) {
    if (!item || item.closed) return;
    item.closed = true;
    if (item.custom) {
      let input = '';
      try {
        const parsed = JSON.parse(item.args || '{}');
        input = typeof parsed.input === 'string' ? parsed.input : (parsed.input == null ? '' : String(parsed.input));
      } catch (_) { input = item.args || ''; }
      if (input) {
        emit('response.custom_tool_call_input.delta', {
          type: 'response.custom_tool_call_input.delta',
          item_id: item.id, output_index: item.outputIndex, delta: input,
        });
      }
      emit('response.custom_tool_call_input.done', {
        type: 'response.custom_tool_call_input.done',
        item_id: item.id, output_index: item.outputIndex, input,
      });
      const finalItem = {
        id: item.id, type: 'custom_tool_call', status: 'completed',
        call_id: item.callId, name: item.name, input,
      };
      emit('response.output_item.done', {
        type: 'response.output_item.done', output_index: item.outputIndex, item: finalItem,
      });
      outputItems.push(finalItem);
      return;
    }
    const args = item.args || '{}';
    emit('response.function_call_arguments.done', {
      type: 'response.function_call_arguments.done',
      item_id: item.id, output_index: item.outputIndex, arguments: args,
    });
    const finalItem = {
      id: item.id, type: 'function_call', status: 'completed',
      call_id: item.callId, name: item.name, arguments: args,
    };
    emit('response.output_item.done', {
      type: 'response.output_item.done', output_index: item.outputIndex, item: finalItem,
    });
    outputItems.push(finalItem);
  }

  function onChunk(chunk) {
    if (!chunk || typeof chunk !== 'object') return;
    if (!started) start();
    if (chunk.usage) usage = normalizeUsage(chunk.usage);
    const choice = chunk.choices && chunk.choices[0];
    if (!choice) return;
    const delta = choice.delta || {};
    if (typeof delta.content === 'string' && delta.content) {
      const item = openMessage();
      item.text += delta.content;
      emit('response.output_text.delta', {
        type: 'response.output_text.delta',
        item_id: item.id, output_index: item.outputIndex, content_index: 0, delta: delta.content,
      });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const key = Number.isInteger(tc.index) ? tc.index : 0;
        let item = toolByKey.get(key);
        if (!item) item = openTool(key, tc);
        const frag = tc.function && typeof tc.function.arguments === 'string' ? tc.function.arguments : '';
        if (frag) {
          item.args += frag;
          if (!item.custom) {
            emit('response.function_call_arguments.delta', {
              type: 'response.function_call_arguments.delta',
              item_id: item.id, output_index: item.outputIndex, delta: frag,
            });
          }
        }
      }
    }
  }

  function finish() {
    if (finished) return;
    finished = true;
    if (!started) start();
    closeMessage();
    const tools = Array.from(toolByKey.values()).sort((a, b) => a.outputIndex - b.outputIndex);
    for (const item of tools) closeTool(item);
    const total = usage.total_tokens || (usage.prompt_tokens + usage.completion_tokens);
    emit('response.completed', {
      type: 'response.completed',
      response: {
        id: responseId, object: 'response', created_at: createdAt, status: 'completed',
        model, output: outputItems.slice(),
        usage: {
          input_tokens: usage.prompt_tokens, input_tokens_details: { cached_tokens: 0 },
          output_tokens: usage.completion_tokens, output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: total,
        },
      },
    });
  }

  function fail(message) {
    if (finished) return;
    finished = true;
    emit('response.failed', {
      type: 'response.failed',
      response: {
        id: responseId, object: 'response', created_at: createdAt, status: 'failed',
        model, output: outputItems.slice(),
        error: { code: 'server_error', message: String(message || 'upstream error') },
      },
    });
  }

  return { start, onChunk, finish, fail, getUsage: () => ({ ...usage }) };
}

function chatCompletionToResponsesObject(completion, opts = {}) {
  const choice = (completion.choices && completion.choices[0]) || {};
  const msg = choice.message || {};
  const customTools = opts.customTools instanceof Set ? opts.customTools : new Set();
  const output = [];
  if (typeof msg.content === 'string' && msg.content) {
    output.push({
      id: 'msg_' + crypto.randomBytes(12).toString('hex'),
      type: 'message', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: msg.content, annotations: [] }],
    });
  }
  for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    const name = (tc.function && tc.function.name) || '';
    const rawArgs = (tc.function && tc.function.arguments) || '{}';
    if (customTools.has(name)) {
      let input = '';
      try {
        const parsed = JSON.parse(rawArgs);
        input = typeof parsed.input === 'string' ? parsed.input : (parsed.input == null ? '' : String(parsed.input));
      } catch (_) { input = rawArgs; }
      output.push({
        id: 'ctc_' + crypto.randomBytes(10).toString('hex'),
        type: 'custom_tool_call', status: 'completed',
        call_id: tc.id || ('call_' + crypto.randomBytes(8).toString('hex')), name, input,
      });
    } else {
      output.push({
        id: 'fc_' + crypto.randomBytes(10).toString('hex'),
        type: 'function_call', status: 'completed',
        call_id: tc.id || ('call_' + crypto.randomBytes(8).toString('hex')), name, arguments: rawArgs,
      });
    }
  }
  const usage = normalizeUsage(completion.usage || {});
  return {
    id: 'resp_' + crypto.randomBytes(12).toString('hex'),
    object: 'response',
    created_at: nowSeconds(),
    status: 'completed',
    model: opts.model || completion.model || '',
    output,
    usage: {
      input_tokens: usage.prompt_tokens, input_tokens_details: { cached_tokens: 0 },
      output_tokens: usage.completion_tokens, output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: usage.total_tokens || (usage.prompt_tokens + usage.completion_tokens),
    },
  };
}

function estimateAnthropicInputTokens(body) {
  try {
    const text = JSON.stringify({ system: body.system, messages: body.messages, tools: body.tools });
    return Math.max(1, Math.ceil(String(text || '').length / 4));
  } catch (_) {
    return 1;
  }
}

/* ================= HTTP 辅助 ================= */

function sendJson(res, status, obj) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) { try { res.end(); } catch (_) {} return; }
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendOpenAiError(res, status, message, type) {
  sendJson(res, status, {
    error: { message: String(message || 'error'), type: type || 'api_error', code: status || 500, param: null },
  });
}

function sendAnthropicError(res, status, message, type) {
  sendJson(res, status, {
    type: 'error',
    error: { type: type || 'api_error', message: String(message || 'error') },
  });
}

function anthropicErrorType(status) {
  if (status === 400 || status === 422) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status === 529) return 'overloaded_error';
  return 'api_error';
}

function startSse(res) {
  if (res.headersSent || res.writableEnded) return false;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'access-control-allow-origin': '*',
  });
  return true;
}

function writeSseData(res, data) {
  if (res.writableEnded) return;
  res.write('data: ' + data + '\n\n');
}

function writeAnthropicEvent(res, event, payload) {
  if (res.writableEnded) return;
  res.write('event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n');
}

function writeResponsesEvent(res, event, payload) {
  if (res.writableEnded) return;
  res.write('event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n');
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length || chunk.byteLength || 0;
      if (size > maxBytes) {
        aborted = true;
        reject(httpError(413, '请求体过大', 'invalid_request_error'));
        try { req.destroy(); } catch (_) {}
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); }
      catch (_) { reject(httpError(400, '请求体不是合法的 JSON', 'invalid_request_error')); }
    });
    req.on('error', (error) => { if (!aborted) reject(error); });
  });
}

async function* readBodyLines(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        yield line;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) yield buffer.replace(/\r$/, '');
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
}

function parseSseDataLine(line) {
  if (!line || line.startsWith(':')) return null;
  if (!line.startsWith('data:')) return null;
  const raw = line.slice(5).trim();
  if (!raw) return null;
  if (raw === '[DONE]') return { done: true };
  try { return { chunk: JSON.parse(raw) }; } catch (_) { return null; }
}

/* ================= 网关实现 ================= */

function createModelGateway(options) {
  const dataDir = options.dataDir;
  if (!dataDir) throw new Error('createModelGateway requires dataDir');
  const configFile = path.join(dataDir, CONFIG_FILE_NAME);
  const apiHost = String(options.apiHost || '').replace(/\/+$/, '');
  const log = typeof options.log === 'function' ? options.log : () => {};
  const getAccessToken = typeof options.getAccessToken === 'function' ? options.getAccessToken : async () => null;
  const listModelsFn = typeof options.listModels === 'function' ? options.listModels : () => [];
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch.bind(globalThis);
  const onRequestFinished = typeof options.onRequestFinished === 'function' ? options.onRequestFinished : null;
  const clientVersion = String(options.clientVersion || process.env.WBSD_CLIENT_VERSION || DEFAULT_CLIENT_VERSION);
  const fixedPort = options.port;

  let server = null;
  let actualPort = 0;
  let running = false;
  let starting = null;
  let config = loadConfig();
  const stats = {
    total: 0,
    active: 0,
    dayKey: localDayKey(),
    today: 0,
    byEndpoint: {},
    recent: [],
  };

  function localDayKey() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function defaultConfig() {
    return {
      enabled: true,
      port: DEFAULT_PORT,
      apiKey: newApiKey(),
      defaultModel: options.defaultModel || DEFAULT_UPSTREAM_MODEL,
      createdAt: new Date().toISOString(),
    };
  }

  function loadConfig() {
    let raw = null;
    let loaded = false;
    try {
      raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      loaded = !!(raw && typeof raw === 'object');
    } catch (_) {}
    const cfg = Object.assign(defaultConfig(), loaded ? raw : {});
    let dirty = !loaded;
    if (!cfg.apiKey || typeof cfg.apiKey !== 'string' || cfg.apiKey.length < 16) { cfg.apiKey = newApiKey(); dirty = true; }
    if (!Number.isFinite(Number(cfg.port)) || Number(cfg.port) < 1024 || Number(cfg.port) > 65535) { cfg.port = DEFAULT_PORT; dirty = true; }
    if (typeof cfg.defaultModel !== 'string' || !cfg.defaultModel.trim()) { cfg.defaultModel = options.defaultModel || DEFAULT_UPSTREAM_MODEL; dirty = true; }
    cfg.enabled = cfg.enabled !== false;
    if (dirty) saveConfig(cfg);
    return cfg;
  }

  function saveConfig(cfg) {
    try {
      replaceFileWithRetry(configFile, JSON.stringify(cfg, null, 2), undefined);
    } catch (error) {
      log('[model-gateway] 保存配置失败: ' + error.message);
    }
  }

  function safeListModels() {
    try {
      const list = listModelsFn();
      if (!Array.isArray(list)) return [];
      const seen = new Set();
      const out = [];
      for (const item of list) {
        if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) continue;
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push({ id: item.id, name: typeof item.name === 'string' && item.name ? item.name : item.id, free: !!item.free });
      }
      return out;
    } catch (_) { return []; }
  }

  function resolveModel(requested) {
    const defaultModel = config.defaultModel || options.defaultModel || DEFAULT_UPSTREAM_MODEL;
    const requestedModel = String(requested || '').trim();
    if (!requestedModel) return { upstreamModel: defaultModel, echoModel: defaultModel };
    const models = safeListModels();
    const wanted = requestedModel.toLowerCase();
    if (wanted === defaultModel.toLowerCase()) return { upstreamModel: defaultModel, echoModel: requestedModel };
    const match = models.find((m) => m.id.toLowerCase() === wanted);
    if (match) return { upstreamModel: match.id, echoModel: requestedModel };
    return { upstreamModel: defaultModel, echoModel: requestedModel };
  }

  function extractApiKey(req) {
    const auth = String(req.headers.authorization || '');
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    if (match) return match[1].trim();
    if (req.headers['x-api-key']) return String(req.headers['x-api-key']).trim();
    return '';
  }

  function isAuthorized(req) {
    const provided = extractApiKey(req);
    if (!provided) return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(config.apiKey);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function buildUpstreamHeaders(token) {
    const reqId = crypto.randomUUID();
    return {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      authorization: 'Bearer ' + token,
      'user-agent': 'WorkBuddy/' + clientVersion,
      'x-ide-type': 'WorkBuddy',
      'x-ide-name': 'WorkBuddy',
      'x-request-id': reqId,
      'x-conversation-request-id': reqId,
      'x-conversation-id': crypto.randomUUID(),
      'x-conversation-message-id': crypto.randomUUID(),
      origin: apiHost,
      referer: apiHost + '/',
    };
  }

  async function readUpstreamError(response) {
    let text = '';
    try { text = await response.text(); } catch (_) {}
    let message = '';
    let code = '';
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        const errObj = parsed.error && typeof parsed.error === 'object' ? parsed.error : null;
        message = String(parsed.msg || parsed.message || (errObj && errObj.message) || '');
        if (parsed.code !== undefined && parsed.code !== null) code = String(parsed.code);
      }
    } catch (_) {}
    if (!message) message = text.slice(0, 400) || ('HTTP ' + response.status);
    return { status: response.status, message, code };
  }

  function upstreamErrorMessage(info) {
    if (info.status === 401) {
      return 'WorkDaddy 当前账号的登录态已失效，请在 WorkDaddy 面板刷新登录状态或重新登录后重试（' + info.message + '）';
    }
    if (info.status === 429) return 'WorkBuddy 官方接口触发限流，请稍后重试（' + info.message + '）';
    return info.message + (info.code ? '（code ' + info.code + '）' : '');
  }

  function recordRequest(entry) {
    const day = localDayKey();
    if (stats.dayKey !== day) { stats.dayKey = day; stats.today = 0; }
    stats.total += 1;
    stats.today += 1;
    const endpoint = entry.endpoint || '';
    stats.byEndpoint[endpoint] = (stats.byEndpoint[endpoint] || 0) + 1;
    stats.recent.unshift({
      at: new Date().toISOString(),
      endpoint,
      model: entry.model || '',
      upstreamModel: entry.upstreamModel || '',
      free: /-free$/i.test(String(entry.upstreamModel || '')),
      stream: !!entry.stream,
      status: entry.status,
      ms: entry.ms,
      inputTokens: entry.inputTokens || 0,
      outputTokens: entry.outputTokens || 0,
      error: entry.error ? String(entry.error).slice(0, 200) : '',
    });
    if (stats.recent.length > MAX_RECENT_REQUESTS) stats.recent.length = MAX_RECENT_REQUESTS;
  }

  async function proxyChat(ctx) {
    const { req, res, chatBody, mode, echoModel, stream, endpoint } = ctx;
    const started = Date.now();
    stats.active += 1;
    let recorded = false;
    let upstreamModel = '';
    let tokenInfo = null;
    const finishRecord = (status, usage, error) => {
      if (recorded) return;
      recorded = true;
      stats.active = Math.max(0, stats.active - 1);
      const u = usage ? normalizeUsage(usage) : { prompt_tokens: 0, completion_tokens: 0 };
      const ms = Date.now() - started;
      recordRequest({
        endpoint, model: echoModel, upstreamModel, stream, status, ms,
        inputTokens: u.prompt_tokens, outputTokens: u.completion_tokens, error,
      });
      if (onRequestFinished) {
        try {
          onRequestFinished({
            endpoint, model: echoModel, upstreamModel,
            free: /-free$/i.test(String(upstreamModel || '')), stream, status, ms,
            inputTokens: u.prompt_tokens, outputTokens: u.completion_tokens,
            error: error ? String(error).slice(0, 200) : '',
            uid: tokenInfo && tokenInfo.uid ? String(tokenInfo.uid) : '',
          });
        } catch (_) {}
      }
    };
    const isAnthropic = mode === 'anthropic';
    const sendErr = (status, message, type) => {
      if (isAnthropic) sendAnthropicError(res, status, message, type || anthropicErrorType(status));
      else sendOpenAiError(res, status, message, type || (status === 429 ? 'rate_limit_error' : status === 401 ? 'authentication_error' : status === 400 ? 'invalid_request_error' : 'api_error'));
    };

    const ac = new AbortController();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on('close', onClose);
    let timeout = null;
    try {
      tokenInfo = null;
      try { tokenInfo = await getAccessToken(); } catch (error) { tokenInfo = null; }
      const token = tokenInfo && tokenInfo.token;
      if (!token) {
        finishRecord(401, null, 'no access token');
        return sendErr(401, 'WorkDaddy 当前没有可用的登录账号，请先在 WorkDaddy 面板登录 WorkBuddy 账号', 'authentication_error');
      }
      if (!apiHost) {
        finishRecord(500, null, 'apiHost missing');
        return sendErr(500, '未配置 WorkBuddy API 地址', 'api_error');
      }
      timeout = setTimeout(() => ac.abort(), REQUEST_TIMEOUT_MS);
      let upstream;
      try {
        upstream = await fetchImpl(apiHost + '/v2/chat/completions', {
          method: 'POST',
          headers: buildUpstreamHeaders(token),
          body: JSON.stringify(chatBody),
          signal: ac.signal,
        });
      } catch (error) {
        finishRecord(502, null, error && error.message);
        return sendErr(502, '请求 WorkBuddy 官方接口失败：' + (error && error.message || error), 'api_error');
      }
      if (!upstream || !upstream.ok || !upstream.body) {
        const info = await readUpstreamError(upstream);
        const message = upstreamErrorMessage(info);
        finishRecord(info.status || 502, null, message);
        const status = info.status && info.status >= 400 && info.status < 600 ? info.status : 502;
        return sendErr(status, message);
      }

      let usage = null;
      let upstreamError = '';
      const noteUpstreamModel = (chunk) => {
        if (!upstreamModel && chunk && typeof chunk.model === 'string' && chunk.model) upstreamModel = chunk.model;
      };
      try {
        if (mode === 'openai') {
          if (stream) {
            startSse(res);
            let sawDone = false;
            for await (const line of readBodyLines(upstream.body)) {
              const parsed = parseSseDataLine(line);
              if (!parsed) continue;
              if (parsed.done) { sawDone = true; writeSseData(res, '[DONE]'); break; }
              const chunk = parsed.chunk;
              if (!chunk || typeof chunk !== 'object') continue;
              noteUpstreamModel(chunk);
              if (chunk.usage) usage = chunk.usage;
              if (chunk.error && !chunk.choices) { upstreamError = String(chunk.error.message || chunk.error); }
              if (echoModel) chunk.model = echoModel;
              writeSseData(res, JSON.stringify(chunk));
            }
            if (!sawDone && !res.writableEnded) writeSseData(res, '[DONE]');
            if (!res.writableEnded) res.end();
            const u = usage ? normalizeUsage(usage) : null;
            finishRecord(upstreamError ? 502 : 200, u, upstreamError);
          } else {
            const aggregator = createChatAggregator();
            for await (const line of readBodyLines(upstream.body)) {
              const parsed = parseSseDataLine(line);
              if (!parsed || parsed.done) continue;
              const chunk = parsed.chunk;
              if (!chunk || typeof chunk !== 'object') continue;
              noteUpstreamModel(chunk);
              if (chunk.error && !chunk.choices) upstreamError = String(chunk.error.message || chunk.error);
              aggregator.onChunk(chunk);
            }
            if (upstreamError && !aggregator.result().choices[0].message.content) {
              finishRecord(502, null, upstreamError);
              return sendErr(502, '上游返回错误：' + upstreamError);
            }
            const completion = aggregator.result();
            if (echoModel) completion.model = echoModel;
            usage = completion.usage;
            finishRecord(200, usage, upstreamError || '');
            sendJson(res, 200, completion);
          }
        } else if (mode === 'anthropic') {
          const translator = createAnthropicTranslator({
            model: echoModel,
            write: (event, payload) => writeAnthropicEvent(res, event, payload),
          });
          if (stream) {
            startSse(res);
            translator.start();
            for await (const line of readBodyLines(upstream.body)) {
              const parsed = parseSseDataLine(line);
              if (!parsed) continue;
              if (parsed.done) break;
              const chunk = parsed.chunk;
              if (!chunk || typeof chunk !== 'object') continue;
              noteUpstreamModel(chunk);
              if (chunk.error && !chunk.choices) { upstreamError = String(chunk.error.message || chunk.error); break; }
              translator.onChunk(chunk);
            }
            if (upstreamError) translator.fail(upstreamError);
            else translator.finish();
            if (!res.writableEnded) res.end();
            usage = translator.getUsage();
            finishRecord(upstreamError ? 502 : 200, usage, upstreamError);
          } else {
            const aggregator = createChatAggregator();
            for await (const line of readBodyLines(upstream.body)) {
              const parsed = parseSseDataLine(line);
              if (!parsed || parsed.done) continue;
              const chunk = parsed.chunk;
              if (!chunk || typeof chunk !== 'object') continue;
              noteUpstreamModel(chunk);
              if (chunk.error && !chunk.choices) upstreamError = String(chunk.error.message || chunk.error);
              aggregator.onChunk(chunk);
            }
            const completion = aggregator.result();
            const message = chatCompletionToAnthropicMessage(completion, echoModel);
            usage = { prompt_tokens: message.usage.input_tokens, completion_tokens: message.usage.output_tokens };
            finishRecord(upstreamError ? 502 : 200, usage, upstreamError);
            if (upstreamError && !completion.choices[0].message.content) return sendErr(502, '上游返回错误：' + upstreamError);
            sendJson(res, 200, message);
          }
        } else if (mode === 'responses') {
          const translator = createResponsesTranslator({
            model: echoModel,
            customTools: ctx.customTools,
            write: (event, payload) => writeResponsesEvent(res, event, payload),
          });
          if (stream) {
            startSse(res);
            translator.start();
            for await (const line of readBodyLines(upstream.body)) {
              const parsed = parseSseDataLine(line);
              if (!parsed) continue;
              if (parsed.done) break;
              const chunk = parsed.chunk;
              if (!chunk || typeof chunk !== 'object') continue;
              noteUpstreamModel(chunk);
              if (chunk.error && !chunk.choices) { upstreamError = String(chunk.error.message || chunk.error); break; }
              translator.onChunk(chunk);
            }
            if (upstreamError) translator.fail(upstreamError);
            else translator.finish();
            if (!res.writableEnded) res.end();
            usage = translator.getUsage();
            finishRecord(upstreamError ? 502 : 200, usage, upstreamError);
          } else {
            const aggregator = createChatAggregator();
            for await (const line of readBodyLines(upstream.body)) {
              const parsed = parseSseDataLine(line);
              if (!parsed || parsed.done) continue;
              const chunk = parsed.chunk;
              if (!chunk || typeof chunk !== 'object') continue;
              noteUpstreamModel(chunk);
              if (chunk.error && !chunk.choices) upstreamError = String(chunk.error.message || chunk.error);
              aggregator.onChunk(chunk);
            }
            const completion = aggregator.result();
            const response = chatCompletionToResponsesObject(completion, {
              model: echoModel, customTools: ctx.customTools,
            });
            usage = completion.usage;
            finishRecord(upstreamError ? 502 : 200, usage, upstreamError);
            if (upstreamError && !completion.choices[0].message.content) return sendErr(502, '上游返回错误：' + upstreamError);
            sendJson(res, 200, response);
          }
        }
      } catch (error) {
        const aborted = ac.signal.aborted || res.writableEnded;
        const message = aborted ? 'client disconnected' : (error && error.message || String(error));
        if (!res.headersSent) {
          finishRecord(aborted ? 499 : 502, usage, message);
          return sendErr(aborted ? 499 : 502, message);
        }
        try { if (!res.writableEnded) res.end(); } catch (_) {}
        finishRecord(aborted ? 499 : 502, usage, message);
      }
    } finally {
      if (timeout) clearTimeout(timeout);
      res.removeListener('close', onClose);
    }
  }

  function buildOpenAiChatBody(body, upstreamModel) {
    const out = { model: upstreamModel, stream: true };
    const copy = ['messages', 'max_tokens', 'temperature', 'top_p', 'tools', 'tool_choice', 'stop', 'presence_penalty', 'frequency_penalty', 'n', 'response_format', 'seed'];
    for (const key of copy) {
      if (body[key] !== undefined) out[key] = body[key];
    }
    if (Array.isArray(out.messages)) out.messages = normalizeChatMessages(out.messages);
    if (out.max_tokens === undefined && body.max_completion_tokens !== undefined) out.max_tokens = body.max_completion_tokens;
    if (out.max_tokens !== undefined) out.max_tokens = clampMaxTokens(out.max_tokens, 8192);
    const effort = normalizeUpstreamEffort(body.reasoning_effort !== undefined ? body.reasoning_effort : (body.reasoning && body.reasoning.effort));
    if (effort) out.reasoning_effort = effort;
    return out;
  }

  async function handleModels(req, res) {
    const models = safeListModels();
    const defaultModel = config.defaultModel || options.defaultModel || DEFAULT_UPSTREAM_MODEL;
    if (!models.some((m) => m.id === defaultModel)) {
      models.unshift({ id: defaultModel, name: defaultModel, free: false });
    }
    const anthropicStyle = !!req.headers['anthropic-version'] || /anthropic/i.test(String(req.headers['user-agent'] || ''));
    if (anthropicStyle) {
      return sendJson(res, 200, {
        data: models.map((m) => ({
          type: 'model',
          id: m.id,
          display_name: m.name || m.id,
          created_at: '2025-01-01T00:00:00Z',
        })),
        has_more: false,
        first_id: models.length ? models[0].id : null,
        last_id: models.length ? models[models.length - 1].id : null,
      });
    }
    return sendJson(res, 200, {
      object: 'list',
      data: models.map((m) => ({
        id: m.id,
        object: 'model',
        created: 1735689600,
        owned_by: 'workdaddy',
        display_name: m.name || m.id,
        ...(m.free ? { free: true } : {}),
      })),
    });
  }

  async function handleChatCompletions(req, res) {
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, '请求体必须是 JSON 对象', 'invalid_request_error');
    if (!Array.isArray(body.messages) || !body.messages.length) throw httpError(400, 'messages 字段缺失或为空', 'invalid_request_error');
    const resolved = resolveModel(body.model);
    const chatBody = buildOpenAiChatBody(body, resolved.upstreamModel);
    await proxyChat({
      req, res, chatBody, mode: 'openai',
      echoModel: resolved.echoModel, stream: body.stream === true,
      endpoint: '/v1/chat/completions',
    });
  }

  async function handleAnthropicMessages(req, res) {
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, '请求体必须是 JSON 对象', 'invalid_request_error');
    if (!Array.isArray(body.messages)) throw httpError(400, 'messages 字段缺失', 'invalid_request_error');
    const resolved = resolveModel(body.model);
    const converted = anthropicToChatRequest(body, { defaultModel: config.defaultModel, upstreamModel: resolved.upstreamModel });
    if (!converted.chatBody.messages.length) throw httpError(400, 'messages 不能为空', 'invalid_request_error');
    await proxyChat({
      req, res, chatBody: converted.chatBody, mode: 'anthropic',
      echoModel: resolved.echoModel, stream: body.stream === true,
      endpoint: '/v1/messages',
    });
  }

  async function handleAnthropicCountTokens(req, res) {
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (!body || typeof body !== 'object') throw httpError(400, '请求体必须是 JSON 对象', 'invalid_request_error');
    sendJson(res, 200, { input_tokens: estimateAnthropicInputTokens(body) });
  }

  async function handleResponses(req, res) {
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, '请求体必须是 JSON 对象', 'invalid_request_error');
    const resolved = resolveModel(body.model);
    const converted = responsesToChatRequest(body, { defaultModel: config.defaultModel, upstreamModel: resolved.upstreamModel });
    if (!converted.chatBody.messages.length) throw httpError(400, 'input 不能为空', 'invalid_request_error');
    await proxyChat({
      req, res, chatBody: converted.chatBody, mode: 'responses',
      echoModel: resolved.echoModel, stream: body.stream === true,
      customTools: converted.customTools,
      endpoint: '/v1/responses',
    });
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://' + GATEWAY_HOST);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type, x-api-key, anthropic-version, openai-beta, x-stainless-lang, x-stainless-package-version',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      return res.end();
    }
    if (req.method === 'GET' && (pathname === '/healthz' || pathname === '/')) {
      return sendJson(res, 200, { ok: true, service: 'workdaddy-model-gateway' });
    }
    if (!isAuthorized(req)) {
      if (pathname.startsWith('/v1/messages')) return sendAnthropicError(res, 401, '本地 API Key 无效，请在 WorkDaddy 面板复制正确的 Key', 'authentication_error');
      return sendOpenAiError(res, 401, '本地 API Key 无效，请在 WorkDaddy 面板复制正确的 Key', 'authentication_error');
    }
    try {
      if (req.method === 'GET' && pathname === '/v1/models') return await handleModels(req, res);
      if (req.method === 'POST' && pathname === '/v1/chat/completions') return await handleChatCompletions(req, res);
      if (req.method === 'POST' && pathname === '/v1/messages') return await handleAnthropicMessages(req, res);
      if (req.method === 'POST' && (pathname === '/v1/messages/count_tokens' || pathname === '/messages/count_tokens')) {
        return await handleAnthropicCountTokens(req, res);
      }
      if (req.method === 'POST' && pathname === '/v1/responses') return await handleResponses(req, res);
      if (pathname.startsWith('/v1/messages')) return sendAnthropicError(res, 404, '未知接口: ' + req.method + ' ' + pathname, 'not_found_error');
      return sendOpenAiError(res, 404, '未知接口: ' + req.method + ' ' + pathname, 'not_found_error');
    } catch (error) {
      const status = Number(error && error.status) || 500;
      const message = (error && error.message) || 'internal error';
      if (status >= 500) log('[model-gateway] ' + req.method + ' ' + pathname + ' 失败: ' + message);
      if (res.headersSent) { try { if (!res.writableEnded) res.end(); } catch (_) {} return; }
      if (pathname.startsWith('/v1/messages')) return sendAnthropicError(res, status, message, error.errorType || anthropicErrorType(status));
      return sendOpenAiError(res, status, message, error.errorType || (status === 400 ? 'invalid_request_error' : 'api_error'));
    }
  }

  function listen(port) {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        handleRequest(req, res).catch((error) => {
          log('[model-gateway] 未捕获请求错误: ' + (error && error.message || error));
          try { if (!res.headersSent) sendOpenAiError(res, 500, 'internal error'); else if (!res.writableEnded) res.end(); } catch (_) {}
        });
      });
      srv.on('error', reject);
      srv.listen(port, GATEWAY_HOST, () => {
        srv.removeListener('error', reject);
        srv.on('error', (error) => log('[model-gateway] 服务错误: ' + error.message));
        resolve(srv);
      });
    });
  }

  async function start() {
    if (running) return status();
    if (!config.enabled) return status();
    if (starting) return starting;
    starting = (async () => {
      const basePort = Number.isFinite(Number(fixedPort)) ? Number(fixedPort) : Number(config.port) || DEFAULT_PORT;
      const candidates = fixedPort !== undefined && fixedPort !== null
        ? [basePort]
        : Array.from({ length: PORT_FALLBACK_RANGE + 1 }, (_, i) => basePort + i).filter((p) => p > 0 && p <= 65535);
      let lastError = null;
      for (const port of candidates) {
        try {
          const srv = await listen(port);
          server = srv;
          actualPort = (srv.address() && srv.address().port) || port;
          running = true;
          log('[model-gateway] 本地模型 API 已启动: http://' + GATEWAY_HOST + ':' + actualPort);
          return status();
        } catch (error) {
          lastError = error;
          if (error && error.code === 'EADDRINUSE') continue;
          break;
        }
      }
      running = false;
      server = null;
      actualPort = 0;
      log('[model-gateway] 启动失败: ' + (lastError && lastError.message || '未知错误'));
      return status();
    })();
    try { return await starting; } finally { starting = null; }
  }

  async function stop() {
    const srv = server;
    server = null;
    running = false;
    actualPort = 0;
    if (!srv) return;
    await new Promise((resolve) => {
      try { srv.close(() => resolve()); } catch (_) { resolve(); }
      try { if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections(); } catch (_) {}
      setTimeout(resolve, 1500).unref && setTimeout(resolve, 1500).unref();
    });
  }

  function status() {
    const baseUrl = actualPort ? 'http://' + GATEWAY_HOST + ':' + actualPort : '';
    return {
      enabled: !!config.enabled,
      running,
      host: GATEWAY_HOST,
      port: actualPort || (Number(config.port) || DEFAULT_PORT),
      baseUrl,
      openaiBaseUrl: baseUrl ? baseUrl + '/v1' : '',
      anthropicBaseUrl: baseUrl,
      apiKey: config.apiKey,
      defaultModel: config.defaultModel,
      models: safeListModels(),
      stats: {
        total: stats.total,
        active: stats.active,
        today: stats.today,
        byEndpoint: Object.assign({}, stats.byEndpoint),
        recent: stats.recent.slice(0, 20),
      },
    };
  }

  async function updateConfig(patch) {
    const next = Object.assign({}, config);
    let needRestart = false;
    if (patch && typeof patch === 'object') {
      if ('enabled' in patch) {
        const enabled = !!patch.enabled;
        if (enabled !== next.enabled) { next.enabled = enabled; needRestart = true; }
      }
      if ('port' in patch && patch.port !== undefined && patch.port !== null && patch.port !== '') {
        const port = Number(patch.port);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) throw httpError(400, '端口必须在 1024-65535 之间', 'invalid_request_error');
        if (port !== next.port) { next.port = port; needRestart = true; }
      }
      if ('defaultModel' in patch && patch.defaultModel !== undefined) {
        const model = String(patch.defaultModel || '').trim();
        if (!model || !/^[A-Za-z0-9._:\/-]{1,128}$/.test(model)) throw httpError(400, '模型 ID 格式无效', 'invalid_request_error');
        if (model !== next.defaultModel) { next.defaultModel = model; }
      }
    }
    config = next;
    saveConfig(config);
    if (needRestart) { await stop(); await start(); }
    return status();
  }

  async function resetKey() {
    config = Object.assign({}, config, { apiKey: newApiKey() });
    saveConfig(config);
    return status();
  }

  return { start, stop, status, updateConfig, resetKey, configFile };
}

module.exports = {
  DEFAULT_UPSTREAM_MODEL,
  DEFAULT_PORT,
  MAX_OUTPUT_TOKENS,
  clampMaxTokens,
  normalizeChatMessages,
  normalizeUpstreamEffort,
  effortFromAnthropicThinking,
  anthropicToChatRequest,
  convertAnthropicTools,
  convertAnthropicToolChoice,
  createAnthropicTranslator,
  createChatAggregator,
  chatCompletionToAnthropicMessage,
  responsesToChatRequest,
  convertResponsesTools,
  convertResponsesToolChoice,
  createResponsesTranslator,
  chatCompletionToResponsesObject,
  estimateAnthropicInputTokens,
  createModelGateway,
};
