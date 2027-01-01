'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  normalizeChatMessages,
  normalizeUpstreamEffort,
  effortFromAnthropicThinking,
  anthropicToChatRequest,
  createAnthropicTranslator,
  createChatAggregator,
  chatCompletionToAnthropicMessage,
  responsesToChatRequest,
  createResponsesTranslator,
  chatCompletionToResponsesObject,
  estimateAnthropicInputTokens,
  createModelGateway,
} = require('../scripts/model-gateway');

function collectEvents() {
  const events = [];
  return { events, write: (name, payload) => events.push({ name, payload }) };
}

function sseResponse(chunks) {
  const payload = chunks.map((chunk) => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n';
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('anthropicToChatRequest converts system, messages, tools and tool results', () => {
  const converted = anthropicToChatRequest({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 50000,
    system: [{ type: 'text', text: 'You are helpful.' }],
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'checking' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { path: 'a.txt' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'file body' }] },
          { type: 'text', text: 'now summarize' },
        ],
      },
    ],
    tools: [{ name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }],
    tool_choice: { type: 'auto' },
    stream: true,
  }, { defaultModel: 'deepseek-v4.1-flash', upstreamModel: 'deepseek-v4.1-flash' });

  assert.equal(converted.chatBody.model, 'deepseek-v4.1-flash');
  assert.equal(converted.chatBody.stream, true);
  assert.equal(converted.chatBody.max_tokens, 16384);
  assert.equal(converted.echoModel, 'claude-sonnet-4-5-20250929');
  const messages = converted.chatBody.messages;
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[0].content, 'You are helpful.');
  assert.equal(messages[1].content, 'hi');
  assert.deepEqual(messages[2].tool_calls, [{
    id: 'toolu_1', type: 'function', function: { name: 'Read', arguments: '{"path":"a.txt"}' },
  }]);
  assert.equal(messages[3].role, 'tool');
  assert.equal(messages[3].tool_call_id, 'toolu_1');
  assert.equal(messages[3].content, 'file body');
  assert.equal(messages[4].role, 'user');
  assert.equal(messages[4].content, 'now summarize');
  assert.equal(converted.chatBody.tools[0].function.name, 'Read');
  assert.equal(converted.chatBody.tools[0].function.parameters.properties.path.type, 'string');
  assert.equal(converted.chatBody.tool_choice, 'auto');
});

test('createAnthropicTranslator emits a valid Anthropic SSE sequence for text followed by tool use', () => {
  const c = collectEvents();
  const tr = createAnthropicTranslator({ model: 'claude-x', write: c.write });
  tr.start();
  tr.onChunk({ choices: [{ delta: { content: 'Hello' } }] });
  tr.onChunk({ choices: [{ delta: { content: ' world' } }] });
  tr.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '' } }] } }] });
  tr.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"cmd":"ls"}' } }] } }] });
  tr.onChunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 12, completion_tokens: 8 } });
  tr.finish();

  assert.deepEqual(c.events.map((e) => e.name), [
    'message_start',
    'content_block_start', 'content_block_delta', 'content_block_delta',
    'content_block_stop',
    'content_block_start', 'content_block_delta', 'content_block_stop',
    'message_delta', 'message_stop',
  ]);
  assert.equal(c.events[0].payload.message.model, 'claude-x');
  assert.equal(c.events[1].payload.content_block.type, 'text');
  assert.equal(c.events[2].payload.delta.text, 'Hello');
  assert.equal(c.events[5].payload.content_block.type, 'tool_use');
  assert.equal(c.events[5].payload.content_block.id, 'call_1');
  assert.equal(c.events[5].payload.content_block.name, 'Bash');
  assert.equal(c.events[6].payload.delta.partial_json, '{"cmd":"ls"}');
  assert.equal(c.events[8].payload.delta.stop_reason, 'tool_use');
  assert.equal(c.events[8].payload.usage.output_tokens, 8);
  assert.equal(tr.getUsage().input_tokens, 12);
});

test('chat aggregation produces chat.completion and Anthropic message with tool_use', () => {
  const agg = createChatAggregator();
  agg.onChunk({ id: 'x', model: 'upstream-model', choices: [{ delta: { content: 'Hi' } }] });
  agg.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"cmd":' } }] } }] });
  agg.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] } }] });
  agg.onChunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 3 } });
  const completion = agg.result();
  assert.equal(completion.object, 'chat.completion');
  assert.equal(completion.choices[0].message.content, 'Hi');
  assert.equal(completion.choices[0].message.tool_calls[0].function.arguments, '{"cmd":"ls"}');
  assert.equal(completion.choices[0].finish_reason, 'tool_calls');

  const anthropic = chatCompletionToAnthropicMessage(completion, 'claude-x');
  assert.equal(anthropic.type, 'message');
  assert.equal(anthropic.model, 'claude-x');
  assert.equal(anthropic.content[0].text, 'Hi');
  assert.equal(anthropic.content[1].type, 'tool_use');
  assert.equal(anthropic.content[1].name, 'Bash');
  assert.deepEqual(anthropic.content[1].input, { cmd: 'ls' });
  assert.equal(anthropic.stop_reason, 'tool_use');
  assert.equal(anthropic.usage.input_tokens, 5);
  assert.equal(anthropic.usage.output_tokens, 3);
});

test('responsesToChatRequest converts messages, function calls, outputs and custom tools', () => {
  const converted = responsesToChatRequest({
    model: 'gpt-5-codex',
    instructions: 'be brief',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"cmd":"dir"}' },
      { type: 'function_call_output', call_id: 'c1', output: 'file.txt' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] },
    ],
    tools: [
      { type: 'function', name: 'shell', description: 'run', parameters: { type: 'object', properties: {} } },
      { type: 'custom', name: 'apply_patch', description: 'patch', format: {} },
      { type: 'web_search' },
    ],
    tool_choice: 'auto',
    max_output_tokens: 1000,
    stream: true,
  }, { defaultModel: 'deepseek-v4.1-flash', upstreamModel: 'deepseek-v4.1-flash' });

  const messages = converted.chatBody.messages;
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[1].content, 'hi');
  assert.equal(messages[2].role, 'assistant');
  assert.equal(messages[2].tool_calls[0].id, 'c1');
  assert.equal(messages[2].tool_calls[0].function.name, 'shell');
  assert.equal(messages[3].role, 'tool');
  assert.equal(messages[3].tool_call_id, 'c1');
  assert.equal(messages[3].content, 'file.txt');
  assert.equal(messages[4].content, 'next');
  assert.equal(converted.chatBody.tools.length, 2);
  assert.equal(converted.chatBody.tools[0].function.name, 'shell');
  assert.equal(converted.chatBody.tools[1].function.name, 'apply_patch');
  assert.ok(converted.chatBody.tools[1].function.parameters.properties.input);
  assert.ok(converted.customTools.has('apply_patch'));
  assert.equal(converted.chatBody.max_tokens, 1000);
  assert.equal(converted.chatBody.tool_choice, 'auto');
});

test('createResponsesTranslator streams text and function_call events ending with response.completed', () => {
  const c = collectEvents();
  const tr = createResponsesTranslator({ model: 'gpt-5-codex', write: c.write });
  tr.start();
  tr.onChunk({ choices: [{ delta: { content: 'Hi' } }] });
  tr.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'shell', arguments: '' } }] } }] });
  tr.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"cmd":"ls"}' } }] } }] });
  tr.onChunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 4 } });
  tr.finish();

  const names = c.events.map((e) => e.name);
  assert.ok(names.includes('response.created'));
  assert.ok(names.includes('response.output_text.delta'));
  assert.ok(names.includes('response.function_call_arguments.delta'));
  assert.equal(names[names.length - 1], 'response.completed');
  const completed = c.events[c.events.length - 1].payload.response;
  assert.equal(completed.status, 'completed');
  assert.equal(completed.output.length, 2);
  assert.equal(completed.output[0].type, 'message');
  assert.equal(completed.output[0].content[0].text, 'Hi');
  assert.equal(completed.output[1].type, 'function_call');
  assert.equal(completed.output[1].call_id, 'call_1');
  assert.equal(completed.output[1].arguments, '{"cmd":"ls"}');
  assert.equal(completed.usage.input_tokens, 10);
  assert.equal(completed.usage.output_tokens, 4);
});

test('chatCompletionToResponsesObject marks custom tools as custom_tool_call', () => {
  const obj = chatCompletionToResponsesObject({
    choices: [{
      message: {
        content: '',
        tool_calls: [{ id: 'c2', type: 'function', function: { name: 'apply_patch', arguments: '{"input":"*** Begin Patch"}' } }],
      },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 1, completion_tokens: 2 },
  }, { model: 'gpt-5-codex', customTools: new Set(['apply_patch']) });
  assert.equal(obj.output.length, 1);
  assert.equal(obj.output[0].type, 'custom_tool_call');
  assert.equal(obj.output[0].input, '*** Begin Patch');
  assert.equal(obj.output[0].call_id, 'c2');
});

test('estimateAnthropicInputTokens returns a positive estimate', () => {
  const n = estimateAnthropicInputTokens({ system: 'hello', messages: [{ role: 'user', content: 'world' }] });
  assert.ok(Number.isInteger(n) && n > 0);
});

test('reasoning effort maps Anthropic thinking, Codex reasoning and OpenAI reasoning_effort to upstream levels', () => {
  assert.equal(normalizeUpstreamEffort('low'), 'low');
  assert.equal(normalizeUpstreamEffort('minimal'), 'low');
  assert.equal(normalizeUpstreamEffort('medium'), 'high');
  assert.equal(normalizeUpstreamEffort('high'), 'high');
  assert.equal(normalizeUpstreamEffort('xhigh'), 'max');
  assert.equal(normalizeUpstreamEffort('ultra'), 'max');
  assert.equal(normalizeUpstreamEffort('none'), '');
  assert.equal(normalizeUpstreamEffort(''), '');
  assert.equal(normalizeUpstreamEffort(undefined), '');
  assert.equal(normalizeUpstreamEffort('weird-value'), '');

  assert.equal(effortFromAnthropicThinking({ type: 'enabled', budget_tokens: 1024 }), 'low');
  assert.equal(effortFromAnthropicThinking({ type: 'enabled', budget_tokens: 4096 }), 'high');
  assert.equal(effortFromAnthropicThinking({ type: 'enabled', budget_tokens: 32000 }), 'max');
  assert.equal(effortFromAnthropicThinking({ type: 'adaptive' }), 'high');
  assert.equal(effortFromAnthropicThinking({ type: 'disabled' }), '');
  assert.equal(effortFromAnthropicThinking(undefined), '');

  const anthropic = anthropicToChatRequest({
    model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled', budget_tokens: 32000 },
  }, { upstreamModel: 'deepseek-v4.1-flash' });
  assert.equal(anthropic.chatBody.reasoning_effort, 'max');

  const anthropicOff = anthropicToChatRequest({
    model: 'claude-x', messages: [{ role: 'user', content: 'hi' }],
  }, { upstreamModel: 'deepseek-v4.1-flash' });
  assert.equal(anthropicOff.chatBody.reasoning_effort, undefined);

  const responsesLow = responsesToChatRequest({
    model: 'gpt-5-codex', input: 'hi', reasoning: { effort: 'low' },
  }, { upstreamModel: 'deepseek-v4.1-flash' });
  assert.equal(responsesLow.chatBody.reasoning_effort, 'low');

  const responsesNone = responsesToChatRequest({
    model: 'gpt-5-codex', input: 'hi', reasoning: { effort: 'none' },
  }, { upstreamModel: 'deepseek-v4.1-flash' });
  assert.equal(responsesNone.chatBody.reasoning_effort, undefined);
});

test('normalizeChatMessages rewrites developer role to system and keeps other messages intact', () => {
  const input = [
    { role: 'developer', content: 'be brief' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: null, tool_calls: [] },
  ];
  const out = normalizeChatMessages(input);
  assert.equal(out[0].role, 'system');
  assert.equal(out[0].content, 'be brief');
  assert.equal(out[1], input[1]);
  assert.equal(out[2], input[2]);
  assert.equal(input[0].role, 'developer');
  assert.equal(normalizeChatMessages('not-an-array'), 'not-an-array');
});

test('gateway end-to-end with a mock upstream', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-gw-'));
  const calls = [];
  const finished = [];
  const mockFetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, options, body });
    if (Array.isArray(body.messages) && body.messages.some((m) => m && m.role === 'developer')) {
      return new Response(JSON.stringify({ code: 11128, msg: 'Illegal API invocation from an unapproved channel' }), {
        status: 400, headers: { 'content-type': 'application/json' },
      });
    }
    if (Array.isArray(body.messages) && body.messages.some((m) => m.role === 'user' && m.content === 'rate-limit-me')) {
      return new Response(JSON.stringify({ code: 429, msg: 'too many requests' }), {
        status: 429, headers: { 'content-type': 'application/json' },
      });
    }
    if (Array.isArray(body.tools) && body.tools.length) {
      return sseResponse([
        { id: 'x', choices: [{ delta: { content: 'checking' } }] },
        { id: 'x', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_9', type: 'function', function: { name: body.tools[0].function.name, arguments: '{"x":1}' } }] } }] },
        { id: 'x', choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 8, completion_tokens: 4 } },
      ]);
    }
    return sseResponse([
      { id: 'x', model: 'deepseek-v4.1-flash-free', choices: [{ delta: { role: 'assistant', content: '' } }] },
      { id: 'x', choices: [{ delta: { content: 'pong' } }] },
      { id: 'x', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } },
    ]);
  };

  const gw = createModelGateway({
    dataDir: dir,
    apiHost: 'https://api.example.test',
    defaultModel: 'deepseek-v4.1-flash',
    getAccessToken: () => ({ token: 'tok_test', uid: 'u1' }),
    listModels: () => [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek-V4 Pro' },
    ],
    fetchImpl: mockFetch,
    onRequestFinished: (info) => finished.push(info),
    port: 0,
    log: () => {},
  });
  const status = await gw.start();
  assert.equal(status.running, true);
  const base = status.baseUrl;
  const key = status.apiKey;
  const jsonHeaders = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };

  try {
    // 1) 未带 Key 一律 401。
    const noAuth = await fetch(base + '/v1/models');
    assert.equal(noAuth.status, 401);

    // 2) 模型列表（OpenAI 与 Anthropic 两种风格）。
    const modelsJson = await fetch(base + '/v1/models', { headers: { authorization: 'Bearer ' + key } }).then((r) => r.json());
    assert.ok(modelsJson.data.some((m) => m.id === 'deepseek-v4.1-flash'));
    const anthropicModels = await fetch(base + '/v1/models', {
      headers: { authorization: 'Bearer ' + key, 'anthropic-version': '2023-06-01' },
    }).then((r) => r.json());
    assert.equal(anthropicModels.data[0].type, 'model');

    // 3) OpenAI 非流式：上游只收流式，网关聚合后返回 chat.completion；
    //    developer 角色会被规范化为 system（上游对 developer 返回 400 / 11128）。
    const chatRes = await fetch(base + '/v1/chat/completions', {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'developer', content: 'be brief' }, { role: 'user', content: 'ping' }],
      }),
    });
    const chatJson = await chatRes.json();
    assert.equal(chatRes.status, 200);
    assert.equal(chatJson.object, 'chat.completion');
    assert.equal(chatJson.choices[0].message.content, 'pong');
    assert.equal(chatJson.model, 'deepseek-v4.1-flash');
    const lastCall = calls[calls.length - 1];
    assert.equal(lastCall.url, 'https://api.example.test/v2/chat/completions');
    assert.equal(lastCall.options.headers.authorization, 'Bearer tok_test');
    assert.equal(lastCall.options.headers['x-ide-type'], 'WorkBuddy');
    assert.equal(lastCall.body.stream, true);
    assert.equal(lastCall.body.reasoning_effort, undefined);
    assert.equal(lastCall.body.messages[0].role, 'system');
    assert.equal(lastCall.body.messages[0].content, 'be brief');
    assert.equal(lastCall.body.messages[1].role, 'user');

    // 4) OpenAI 流式 + 未知 claude 模型名回落到默认模型。
    const streamRes = await fetch(base + '/v1/chat/completions', {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'ping' }], stream: true, reasoning_effort: 'max' }),
    });
    const streamText = await streamRes.text();
    assert.equal(streamRes.status, 200);
    assert.ok(streamText.includes('data: [DONE]'));
    assert.ok(streamText.includes('"model":"claude-sonnet-4-5"'));
    assert.equal(calls[calls.length - 1].body.model, 'deepseek-v4.1-flash');
    assert.equal(calls[calls.length - 1].body.reasoning_effort, 'max');

    // 5) Anthropic 流式（纯文本）。
    const aRes = await fetch(base + '/v1/messages', {
      method: 'POST', headers: { ...jsonHeaders, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 1024, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    const aText = await aRes.text();
    assert.equal(aRes.status, 200);
    assert.ok(aText.includes('event: message_start'));
    assert.ok(aText.includes('"text":"pong"'));
    assert.ok(aText.includes('event: message_stop'));

    // 6) Anthropic 工具调用：tool_use 块 + input_json_delta + stop_reason=tool_use。
    const tRes = await fetch(base + '/v1/messages', {
      method: 'POST', headers: { ...jsonHeaders, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 1024,
        stream: true,
        tools: [{ name: 'Bash', description: 'run', input_schema: { type: 'object', properties: { cmd: { type: 'string' } } } }],
        thinking: { type: 'enabled', budget_tokens: 32000 },
        messages: [{ role: 'user', content: 'run ls' }],
      }),
    });
    const tText = await tRes.text();
    assert.equal(tRes.status, 200);
    assert.equal(calls[calls.length - 1].body.reasoning_effort, 'max');
    assert.ok(tText.includes('"name":"Bash"'));
    assert.ok(tText.includes('"partial_json":"{\\"x\\":1}"'));
    assert.ok(tText.includes('"stop_reason":"tool_use"'));

    // 7) Anthropic 非流式。
    const aJsonRes = await fetch(base + '/v1/messages', {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 1024, messages: [{ role: 'user', content: 'hi' }] }),
    });
    const aJson = await aJsonRes.json();
    assert.equal(aJson.type, 'message');
    assert.equal(aJson.content[0].text, 'pong');

    // 8) Responses 流式（Codex）。
    const rRes = await fetch(base + '/v1/responses', {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ model: 'gpt-5-codex', instructions: 'brief', input: 'hi', stream: true, reasoning: { effort: 'xhigh' } }),
    });
    const rText = await rRes.text();
    assert.equal(rRes.status, 200);
    assert.ok(rText.includes('event: response.created'));
    assert.ok(rText.includes('event: response.output_text.delta'));
    assert.ok(rText.includes('event: response.completed'));
    assert.equal(calls[calls.length - 1].body.model, 'deepseek-v4.1-flash');
    assert.equal(calls[calls.length - 1].body.reasoning_effort, 'max');

    // 9) count_tokens。
    const ctRes = await fetch(base + '/v1/messages/count_tokens', {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ model: 'claude', messages: [{ role: 'user', content: 'hello' }] }),
    });
    const ct = await ctRes.json();
    assert.ok(ct.input_tokens >= 1);

    // 10) 上游 429 映射为 rate_limit_error。
    const rlRes = await fetch(base + '/v1/chat/completions', {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'rate-limit-me' }] }),
    });
    assert.equal(rlRes.status, 429);
    const rlJson = await rlRes.json();
    assert.equal(rlJson.error.type, 'rate_limit_error');

    // 11) 统计计入请求（chat 非流式/流式、3 次 messages、responses、1 次上游 429）。
    const stat = gw.status();
    assert.ok(stat.stats.total >= 7, 'expected at least 7 recorded requests, got ' + stat.stats.total);
    assert.ok(stat.stats.byEndpoint['/v1/messages'] >= 3);
    assert.ok(stat.stats.recent.length > 0);
    const recentChat = stat.stats.recent.find((x) => x.endpoint === '/v1/chat/completions' && !x.stream && x.status === 200);
    assert.ok(recentChat && recentChat.upstreamModel === 'deepseek-v4.1-flash-free', JSON.stringify(recentChat));
    assert.equal(recentChat.free, true);
    const doneChat = finished.find((x) => x.endpoint === '/v1/chat/completions' && x.status === 200 && !x.stream);
    assert.ok(doneChat, 'onRequestFinished should fire for completed requests');
    assert.equal(doneChat.uid, 'u1');
    assert.equal(doneChat.free, true);
    assert.equal(doneChat.inputTokens, 5);
    assert.equal(doneChat.outputTokens, 1);
    // 状态非 200 的请求同样回调，便于 daemon 区分是否需要刷新积分。
    assert.ok(finished.some((x) => x.status === 429 && x.uid === 'u1'));

    // 11b) 配置（含 API Key）首次启动即落盘，重建实例后 Key 保持不变。
    const cfgFile = path.join(dir, 'model-gateway.json');
    assert.ok(fs.existsSync(cfgFile), 'config file should be written on first start');
    assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).apiKey, key);
    const gwReload = createModelGateway({
      dataDir: dir,
      apiHost: 'https://api.example.test',
      getAccessToken: () => ({ token: 'tok_test', uid: 'u1' }),
      listModels: () => [],
      fetchImpl: mockFetch,
      port: 0,
      log: () => {},
    });
    const reloaded = await gwReload.start();
    await gwReload.stop();
    assert.equal(reloaded.apiKey, key);

    // 12) 重置 Key 后旧 Key 失效、新 Key 可用。
    const reset = await gw.resetKey();
    assert.notEqual(reset.apiKey, key);
    const oldKeyRes = await fetch(base + '/v1/models', { headers: { authorization: 'Bearer ' + key } });
    assert.equal(oldKeyRes.status, 401);
    const newKeyRes = await fetch(base + '/v1/models', { headers: { authorization: 'Bearer ' + reset.apiKey } });
    assert.equal(newKeyRes.status, 200);
  } finally {
    await gw.stop();
  }
  assert.equal(gw.status().running, false);
});

test('gateway reports 401 when the current WorkDaddy account has no token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-gw-'));
  const gw = createModelGateway({
    dataDir: dir,
    apiHost: 'https://api.example.test',
    getAccessToken: () => null,
    listModels: () => [],
    fetchImpl: async () => { throw new Error('should not be called'); },
    port: 0,
    log: () => {},
  });
  const status = await gw.start();
  try {
    const res = await fetch(status.baseUrl + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + status.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 401);
    const json = await res.json();
    assert.equal(json.error.type, 'authentication_error');
  } finally {
    await gw.stop();
  }
});
