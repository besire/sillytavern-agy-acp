// Optional integration with a local SillyTavern checkout, no live accounts or CLI.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { a, assertFailure, base, fixture, greeting, model, post, tool, u } from './helpers.js';

const stRoot = process.env.AGY_TEST_ST_ROOT;
test('SillyTavern Custom backend and extension event', { skip: !stRoot && 'Set AGY_TEST_ST_ROOT to run' }, async t => {
  const st = path.resolve(stRoot);
  const load = file => import(pathToFileURL(path.join(st, file)));
  const require = createRequire(path.join(st, 'package.json'));
  const f = fixture(t, { turnTimeoutMs: 750 });
  const url = await f.listen();
  globalThis.DATA_ROOT = f.root;
  globalThis.COMMAND_LINE_ARGS = { listen: false };
  const { setConfigFilePath } = await load('src/util.js');
  setConfigFilePath(path.join(st, 'default', 'config.yaml'));
  const { router } = await load('src/endpoints/backends/chat-completions.js');
  const express = require('express');
  const app = express();
  let fixtureRequest;
  app.use((req, res, next) => {
    if (!fixtureRequest || req.method !== 'POST' || !['/generate', '/status'].includes(req.url)) return res.sendStatus(404);
    req.user = { directories: { root: f.root } };
    req.body = structuredClone(fixtureRequest);
    next();
  });
  app.use(router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const request = params => ({ chat_completion_source: 'custom', custom_url: url, model, messages: base, stream: false, ...params });
  const generate = async (params, route = '/generate') => {
    fixtureRequest = request(params);
    try {
      return await post('http://127.0.0.1:' + server.address().port + route, {});
    } finally {
      fixtureRequest = null;
    }
  };

  // Exercise the unmodified extension with the real event emitter and the same YAML/SHA libraries as ST.
  globalThis.localStorage = { getItem: () => null };
  const { eventSource, event_types: eventTypes } = await load('public/scripts/events.js');
  let context = {
    eventSource, eventTypes, characterId: 0, characters: [{ avatar: 'fictional.png' }],
    chatId: 'synthetic-chat', chatMetadata: { integrity: 'synthetic-integrity' },
  };
  const window = {
    jQuery: ready => ready(),
    SillyTavern: { getContext: () => context, libs: { yaml: require('yaml'), sha256: require('js-sha256').sha256 } },
  };
  const status = { running: true, bridgeUrl: url, quota: {} };
  const diagnostics = { textContent: '' };
  vm.runInNewContext(fs.readFileSync(new URL('../ui/index.js', import.meta.url), 'utf8'), {
    window, URL, document: { getElementById: id => id === 'agy-acp-worldbook-entries' ? diagnostics : null },
    fetch: async () => ({ ok: true, json: async () => status }),
  });
  const prepare = async params => {
    const data = request(params);
    await eventSource.emit(eventTypes.CHAT_COMPLETION_SETTINGS_READY, data);
    return data;
  };
  const headers = data => JSON.parse(data.custom_include_headers);

  await t.test('S02: scope is stable within a chat, isolated across copies, branches, groups and background requests', async () => {
    const original = context;
    const x = await prepare({ custom_include_headers: 'X-Existing: kept\nx-agy-scope: stale' });
    const value = headers(x)['X-Agy-Scope'];
    assert.match(value, /^[a-f0-9]{64}$/);
    assert.deepEqual(headers(x), { 'X-Existing': 'kept', 'X-Agy-Scope': value });
    const y = await prepare({ type: 'regenerate', custom_url: url + '/chat/completions/',
      custom_include_headers: '- X-Existing: first\n- X-Existing: kept\n- X-Other: also-kept' });
    assert.deepEqual(headers(y), { 'X-Existing': 'kept', 'X-Other': 'also-kept', 'X-Agy-Scope': value });
    const alpha = await generate(x);
    context = { ...original, chatMetadata: { integrity: 'branch' } };
    const z = await prepare({ stream: true, messages: [...base, a(alpha.content), u('分支')] });
    const other = headers(z)['X-Agy-Scope'];
    assert.notEqual(other, value);
    const branch = await generate(z);
    assert.ok(branch.content);
    assert.notEqual(f.prompts()[0].sessionId, f.prompts()[1].sessionId);
    assert.ok(f.starts()[1].system.includes(alpha.content));
    for (const patch of [{ chatId: 'import' }, { groupId: 'group' }, { chatMetadata: {} },
      { characters: [{ avatar: 'second.png' }] }]) {
      context = { ...original, ...patch };
      assert.notEqual(headers(await prepare({}))['X-Agy-Scope'], value);
    }
    context = { ...original, chatId: '', chatMetadata: {} };
    assert.equal((await prepare({})).custom_include_headers, undefined);
    context = original;
    const malformed = await prepare({ custom_include_headers: 'Header: [' });
    assert.equal(malformed.custom_include_headers, 'Header: [');
    assert.notEqual(headers(await prepare({ type: 'quiet' }))['X-Agy-Scope'], value);
    assert.notEqual(headers(await prepare({ type: 'impersonate' }))['X-Agy-Scope'], value);
    assert.equal(headers(await prepare({ type: 'swipe' }))['X-Agy-Scope'], value);
    assert.equal(headers(await prepare({ custom_url: url.replace('127.0.0.1', 'localhost') }))['X-Agy-Scope'], value);
    status.running = false;
    assert.equal((await prepare({})).custom_include_headers, undefined);
    status.running = true;
    for (const patch of [{ chat_completion_source: 'openai' }, { custom_url: 'https://example.invalid/v1' },
      { custom_url: url + '/other' }, { custom_url: 'http://localhost:1/v1' }]) {
      const untouched = await prepare({ ...patch, custom_include_headers: 'X-Existing: kept' });
      assert.equal(untouched.custom_include_headers, 'X-Existing: kept');
    }
  });

  await t.test('W05: world/uid pairs stay local, transformed entries and absent events never override the final request', async () => {
    const messages = [{ role: 'system', content: '站台关闭' }, ...base];
    await eventSource.emit(eventTypes.GENERATION_STARTED, 'normal', {}, false);
    const entry = { world: 'Book-A', uid: 0, content: '站台关闭' };
    await eventSource.emit(eventTypes.WORLD_INFO_ACTIVATED, [entry, entry, { ...entry, world: 'Book-B', content: '{{time}}' }]);
    const data = await prepare({ messages });
    assert.match(diagnostics.textContent, /2 个条目标识.*1 个原文/);
    assert.doesNotMatch(diagnostics.textContent, /Book-|站台|time/);
    assert.deepEqual(data.messages, messages);
    assert.deepEqual(Object.keys(headers(data)), ['X-Agy-Scope']);
    await eventSource.emit(eventTypes.GENERATION_STARTED, 'normal', {}, false);
    const next = await prepare({ messages });
    assert.match(diagnostics.textContent, /未收到/);
    assert.deepEqual(next, data);
    await eventSource.emit(eventTypes.CHAT_CHANGED, 'elsewhere');
    assert.equal(diagnostics.textContent, '');
  });

  await t.test('S01: Custom status and generation work with the recommended base and the old full URL', async () => {
    for (const suffix of ['', '/chat/completions']) {
      const args = { custom_url: url + suffix };
      const models = await generate(args, '/status');
      assert.deepEqual(models.json.data.map(item => item.id), [model]);
      const reply = await generate(args);
      assert.ok(reply.content);
    }
  });

  await t.test('B03 / Q01: Custom forwards limits to the bridge and preserves absent usage', async () => {
    f.pool.clearWarnings();
    const input = [u([{ type: 'text', text: '[no-usage]' },
      { type: 'image_url', image_url: { url: 'https://example.invalid/synthetic.png' } }])];
    const reply = await generate({ messages: input, temperature: 0, top_p: 0.32, max_tokens: 17, n: 2, stop: ['<END>'] });
    assert.ok(reply.content && reply.json.usage == null);
    assert.equal(reply.json.choices.length, 1);
    assert.deepEqual(f.prompts().at(-1).parts, ['text']);
    assert.equal(f.prompts().at(-1).text, '[no-usage]');
    const warnings = f.pool.getStats().warnings.map(w => w.code);
    for (const code of ['parameters_ignored', 'images_ignored', 'single_candidate']) assert.ok(warnings.includes(code), code);
  });

  await t.test('S03: distinguish a 200 error envelope from a successful assistant message', async () => {
    const before = f.prompts().length;
    const error = await generate({ model: 'fixture-high' });
    assert.equal(error.status, 200);
    assertFailure(error);
    assert.equal(error.error.message, 'AGY model selection failed');
    const rejected = await generate({ model: 'fixture-high', stream: true });
    assert.equal(rejected.status, 502);
    assertFailure(rejected, 'model_selection_failed');
    assert.equal(f.prompts().length, before);
  });

  await t.test('S04: normal tools are never wrapped, a valid registered output round trips', async () => {
    for (const choice of ['none', 'auto']) {
      const reply = await generate({ tools: [tool('lookup_catalog')], tool_choice: choice });
      assert.ok(reply.content);
      assert.equal(reply.finish, 'stop');
      assert.deepEqual(reply.calls, []);
    }
    const wrapped = await generate({ tools: [tool()], tool_choice: 'auto', stream: true });
    assert.equal(wrapped.finish, 'tool_calls');
    assert.match(JSON.parse(wrapped.calls[0].function.arguments).text, /^回复-/);
  });

  await t.test('S05: legacy requests with a common greeting rebuild disconnected histories', async () => {
    await generate({ messages: [greeting, u('甲线：乘船出发')] });
    await generate({ messages: [greeting, u('乙线：乘车出发'), a('车到西站。'), u('请继续乙线')] });
    const [x, y] = f.prompts().slice(-2);
    assert.notEqual(x.sessionId, y.sessionId);
    assert.match(f.starts().at(-1).system, /乘车出发[\s\S]*车到西站/);
  });
});
