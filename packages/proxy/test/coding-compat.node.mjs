import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createProxyServer, resolveConfig, responsesProtocol, anthropicProtocol, parseSseDataLines } from '../dist/index.js';

const plan = { stablePrefix: 'stable', dynamicContext: 'dynamic' };
const question = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Explain memory retrieval' }, { type: 'input_image', image_url: 'data:image/png;base64,abc' }] };
const answer = { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '回答' }] };
const reasoning = { type: 'reasoning', encrypted_content: 'opaque', id: 'rs_1', summary: [] };
const call = { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"README.md"}' };
const result = { type: 'function_call_output', call_id: 'call_1', output: 'secret tool output' };
const completed = { id: 'resp_1', status: 'completed', output: [reasoning, answer] };

test('SSE parser handles multiline data frames, comments and CRLF', () => {
  assert.deepEqual(parseSseDataLines('event: test\r\ndata: {"a":\r\ndata: 1}\r\n\r\n: ping\r\n\r\ndata: [DONE]\r\n\r\n'), ['{"a":\n1}']);
});

test('Responses layered injection preserves typed items and original instructions', () => {
  const input = [{ role: 'developer', content: 'original' }, question, reasoning, call, result];
  const body = { input, instructions: 'original instructions', tools: [{ type: 'function', name: 'read_file' }], store: false, include: ['reasoning.encrypted_content'] };
  const out = responsesProtocol.injectContext(body, plan);
  assert.equal(out.instructions, body.instructions);
  assert.equal(out.tools, body.tools);
  assert.deepEqual(out.input.filter(i => !['stable', 'dynamic'].includes(i.content?.[0]?.text)), input);
  assert.equal(out.input[0].content[0].text, 'stable');
  assert.equal(out.input[2].content[0].text, 'dynamic');
  assert.equal(responsesProtocol.extractQuery(body), 'Explain memory retrieval');
  assert.equal(body.input.length, 5);
  const string = responsesProtocol.injectContext({ input: 'question' }, plan);
  assert.equal(string.input[2].content, 'question');
});

test('Responses stateful history is left untouched; only completed final text is captured', () => {
  for (const field of ['conversation', 'previous_response_id']) {
    const body = { input: 'question', [field]: 'abc' };
    assert.equal(responsesProtocol.injectContext(body, plan), body);
    assert.equal(responsesProtocol.extractCaptureText(body, 'answer'), null);
  }
  assert.equal(responsesProtocol.extractResponseText(completed), '回答');
  assert.equal(responsesProtocol.extractResponseText({ ...completed, output: [answer, call] }), '');
  assert.equal(responsesProtocol.extractResponseText({ ...completed, output: [{ ...answer, phase: 'commentary' }] }), '');
  assert.equal(responsesProtocol.extractResponseText({ ...completed, status: 'incomplete' }), '');
  assert.equal(responsesProtocol.aggregateStream(['data: {"type":"response.output_text.delta","delta":"partial"}\n\n']), '');
  const final = 'data: ' + JSON.stringify({ type: 'response.completed', response: completed }) + '\n\n';
  assert.equal(responsesProtocol.aggregateStream([final.slice(0, 22), final.slice(22)]), '回答');
});

test('Claude tool loop does not learn tool results or intermediate assistant text', () => {
  const toolUse = { type: 'tool_use', id: 'tool1', name: 'Read', input: { file_path: 'README.md' } };
  const toolResult = { type: 'tool_result', tool_use_id: 'tool1', content: 'tool secret' };
  const messages = [{ role: 'user', content: 'Explain memory retrieval' }, { role: 'assistant', content: [toolUse] }, { role: 'user', content: [toolResult] }];
  const out = anthropicProtocol.injectContext({ messages }, plan);
  assert.deepEqual(out.messages.slice(1), messages.slice(1));
  assert.equal(anthropicProtocol.extractQuery({ messages }), 'Explain memory retrieval');
  assert.equal(anthropicProtocol.extractResponseText({ stop_reason: 'tool_use', content: [{ type: 'text', text: 'looking' }] }), '');
  const delta = 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"answer"}}\n\n';
  assert.equal(anthropicProtocol.aggregateStream([delta]), '');
  assert.equal(anthropicProtocol.aggregateStream([delta, 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\ndata: {"type":"message_stop"}\n\n']), 'answer');
});

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port)));
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
const json = (res, data, status = 200) => { res.writeHead(status, {'content-type':'application/json'}); res.end(JSON.stringify(data)); };
test('real HTTP proxy: native APIs, passthrough, capture, metadata isolation and SSE bytes', async t => {
  const received = [], captures = [], assembled = [];
  const sse = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"回答"}\n\nevent: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed', response: completed }) + '\n\n';
  const upstream = label => createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    received.push({ label, method: req.method, url: req.url, body, headers: req.headers });
    if (req.url.startsWith('/v1/models')) return json(res, { label, data: [] });
    if (req.url.startsWith('/v1/messages/count_tokens')) return json(res, { input_tokens: 42 });
    if (req.url.startsWith('/v1/responses/compact')) return json(res, { output: [reasoning] });
    if (req.url.startsWith('/v1/chat/completions')) return json(res, { choices: [{ message: { content: 'old chat reply' } }] });
    if (req.url.startsWith('/v1/messages')) return json(res, { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Claude reply' }] });
    if (body.model === 'error') return json(res, completed, 429);
    if (body.model === 'tool') return json(res, { ...completed, output: [answer, call] });
    if (body.model === 'redirect') { res.writeHead(307, { location: '/other' }); return res.end(); }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const bytes = Buffer.from(sse);
      // Deliberately split a multi-byte UTF-8 codepoint across upstream chunks.
      const split = bytes.indexOf(Buffer.from('回答')) + 1;
      res.write(bytes.subarray(0, split)); await delay(5); res.end(bytes.subarray(split));
      return;
    }
    json(res, completed);
  });
  const openai = upstream('openai'), claude = upstream('anthropic');
  const a = await listen(openai), b = await listen(claude);
  const agent = {
    assembleContext: async (...args) => { assembled.push(args); return { items: [
      { id: 'stable', content: 'durable preference', layer: 'L2' }, { id: 'dynamic', content: 'recalled evidence', layer: 'L1' }
    ], reasons: [{ id: 'stable', reason: 'pinned' }], usedTokens: 10, truncated: false }; },
    expandFromText: async () => undefined,
    capture: async (...args) => { captures.push(args); },
  };
  const proxy = createProxyServer({ agent, config: resolveConfig({ 'openai-url': a, 'anthropic-url': b }) });
  const base = await listen(proxy);
  t.after(async () => { await close(proxy); await close(openai); await close(claude); });
  const headers = { authorization: 'Bearer fixture-key', 'content-type': 'application/json', 'x-so-mind-session': 'codex:test', 'x-so-mind-workspace': 'org/repo' };
  const post = (path, body, extra = {}) => fetch(base + path, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const request = { model: 'fixture', input: [question, reasoning, call, result], instructions: 'native', store: false };
  const r = await post('/v1/responses?beta=1', { ...request, stream: true });
  assert.equal(await r.text(), sse);
  assert.equal(received[0].url, '/v1/responses?beta=1');
  assert.equal(received[0].headers.authorization, headers.authorization);
  assert.equal(received[0].headers['x-so-mind-session'], undefined);
  assert.equal(received[0].headers['x-so-mind-workspace'], undefined);
  assert.equal(received[0].body.instructions, 'native');
  assert.deepEqual(received[0].body.input.slice(-3), [reasoning, call, result]);
  assert.match(JSON.stringify(received[0].body), /durable preference/);
  assert.match(JSON.stringify(received[0].body), /recalled evidence/);
  assert.deepEqual(assembled[0][2], { workspace: 'org/repo' });
  await delay(10);
  assert.deepEqual(captures[0], ['Q: Explain memory retrieval\nA: 回答', 'codex:test', { workspace: 'org/repo' }]);
  assert.equal(captures.length, 1);
  const noCapture = async (path, body, expected) => {
    const reply = await post(path, body);
    assert.equal(reply.status, expected);
    await reply.text(); await delay(5);
    assert.equal(captures.length, 1);
  };
  await noCapture('/v1/responses', { ...request, model: 'tool' }, 200);
  await noCapture('/v1/responses', { ...request, model: 'error' }, 429);
  await noCapture('/v1/responses', { ...request, model: 'redirect' }, 502);
  const stateful = { ...request, previous_response_id: 'resp_prev' };
  await noCapture('/v1/responses', stateful, 200);
  assert.deepEqual(received.at(-1).body, stateful);
  await noCapture('/v1/responses/compact', request, 200);
  assert.deepEqual(received.at(-1).body, request);
  await noCapture('/v1/messages/count_tokens?beta=true', { messages: [] }, 200);
  assert.equal(received.at(-1).label, 'anthropic');
  assert.equal(received.at(-1).url, '/v1/messages/count_tokens?beta=true');
  assert.equal((await (await fetch(base + '/v1/models')).json()).label, 'openai');
  assert.equal((await (await fetch(base + '/v1/models', { headers: { 'x-so-mind-client': 'claude', 'anthropic-version': '2023-06-01' } })).json()).label, 'anthropic');
  assert.equal(received.at(-1).headers['x-so-mind-client'], undefined);
  assert.equal((await fetch(base + '/api/hello', { method: 'HEAD' })).status, 204);
  assert.equal((await post('/v1/messages', { messages: [{ role: 'user', content: 'Claude prompt' }] }, { 'anthropic-version': '2023-06-01' })).status, 200);
  assert.equal((await post('/v1/chat/completions', { messages: [{ role:'user', content:'Chat prompt' }] })).status, 200);
  await delay(20);
  assert.equal(captures.length, 3);
  assert.equal(received.at(-2).headers['anthropic-version'], '2023-06-01');
  assert.equal((await post('/v1/responses', request, { 'x-so-memory-session': 'conflict' })).status, 400);
  assert.equal((await post('/v1/responses', null)).status, 400);
  assert.equal((await post('/v1/unknown', {})).status, 404);
});

test('real Agent facade and temporary SQLite store shared by both protocol adapters', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { openProjectMemory } = await import('@so-mind/agent');
  const storeDir = await mkdtemp(join(tmpdir(), 'so-mind-coding-compat-'));
  const { agent, managed } = await openProjectMemory({
    storeDir, cwd: storeDir, chat:false, embedding:false, chineseSegmenter:false, workspace:'fixture/repo',
  });
  const requests = [];
  const upstream = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (req.url === '/v1/messages') return json(res, { stop_reason:'end_turn', content:[{type:'text',text:'Claude fixture answer'}] });
    return json(res, { ...completed, output:[{ ...answer, content:[{type:'output_text',text:'Codex fixture answer'}] }] });
  });
  const origin = await listen(upstream);
  const proxy = createProxyServer({ agent, config:resolveConfig({'openai-url':origin, 'anthropic-url':origin})});
  const base = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); await managed.close(); await rm(storeDir, { recursive:true,force:true }); });
  const seed = await agent.remember({content:'Zirconium fixture convention: use teal filenames for tests.',layer:'L1',visibility:'private'});
  assert.ok(seed.id);
  const request = async (path, body, session) => {
    const res = await fetch(base+path,{method:'POST',headers:{'content-type':'application/json','x-so-mind-session':session,'x-so-mind-workspace':'fixture/repo'},body:JSON.stringify(body)});
    assert.equal(res.status,200);
    await res.text();
  };
  await request('/v1/messages',{messages:[{role:'user',content:'What is the Zirconium fixture convention?'}]},'claude:fixture');
  await request('/v1/responses',{input:'What is the Zirconium fixture convention?'},'codex:fixture');
  for (const body of requests) assert.match(JSON.stringify(body), /use teal filenames for tests/);
  let memories = [];
  for (let i=0;i<50;i++) {
    memories = await agent.recallUnified('fixture answer',{excludeRaw:false,k:20,workspace:'fixture/repo'});
    if (memories.some(m=>m.content.includes('Claude fixture answer')) && memories.some(m=>m.content.includes('Codex fixture answer'))) break;
    await delay(20);
  }
  assert.ok(memories.some(m=>m.layer==='L0' && m.content.includes('Claude fixture answer')));
  assert.ok(memories.some(m=>m.layer==='L0' && m.content.includes('Codex fixture answer')));
});
