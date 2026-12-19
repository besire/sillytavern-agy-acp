import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { a, assertFailure, base, fixture, model, tool, u } from './helpers.js';

test('M01: failed switches produce no prompt, model claim, tool call or usage (JSON and SSE)', async t => {
  const f = fixture(t);
  await f.listen();
  const first = await f.request();
  const messages = [...base, a(first.content), u('第二步')];
  const snapshot = structuredClone(f.pool.getStats().lastTurnMetrics);
  for (const stream of [false, true]) {
    const res = await f.request({ messages, model: 'fixture-high', stream, tools: [tool()] });
    assertFailure(res, 'model_selection_failed');
    assert.equal(res.status, 502);
    assert.equal(res.model, undefined);
    assert.ok(!res.content);
    assert.equal(res.chunks, undefined);
  }
  assert.deepEqual(f.prompts().map(p => p.model), [model]);
  assert.equal(f.entry().client.currentModel, model);
  const stats = f.pool.getStats();
  assert.equal(stats.totals.byModel['fixture-high'], undefined);
  assert.equal(stats.totals.failedTurns, 2);
  assert.deepEqual(stats.lastTurnMetrics, snapshot);
  assert.equal(f.entry().lastPlayerUserText, '第一步');
  const failures = f.logs.filter(l => l.event === 'acp_model_set_failed');
  assert.equal(failures.length, 2);
  assert.equal(failures[0].meta.stage, 'session/set_model');
  assert.equal(failures[0].meta.lastConfirmedModel, model);
  assert.equal(failures[0].meta.requestedModel, 'fixture-high');
  const retry = await f.request({ messages });
  assert.equal(retry.model, model);
  assert.equal(f.starts().length, 1);
  assert.equal(f.prompts().at(-1).text, '第二步');
});

test('a queued SSE request sends only comments before selection and an error frame on rejection',
  { timeout: 20_000 }, async t => {
    const f = fixture(t, { turnTimeoutMs: 15_000 });
    const url = await f.listen({ heartbeatMs: 5000 });
    const controller = new AbortController();
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const running = f.turn([base[0], u('[partial]')], { signal: controller.signal, onChunk: started });
    try {
      await Promise.race([ready, running.then(() => assert.fail('Expected a pending prompt'))]);
      const response = await fetch(url + '/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: base, stream: true, model: 'fixture-high', tools: [tool()] }),
        signal: AbortSignal.timeout(12_000),
      });
      assert.equal(response.status, 200);
      const reader = response.body.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      assert.equal(first, ': keep-alive\n\n');
      assert.equal(f.events('session/set_model').length, 1);
      controller.abort();
      const buffers = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffers.push(value);
      }
      const rest = Buffer.concat(buffers).toString('utf8');
      const frames = rest.split('\n').filter(line => line.startsWith('data: '));
      assert.equal(frames.length, 2);
      assert.equal(frames[1], 'data: [DONE]');
      const failure = JSON.parse(frames[0].slice(6));
      assert.deepEqual(Object.keys(failure), ['error']);
      assert.equal(failure.error.code, 'model_selection_failed');
      assert.equal(f.prompts().length, 1);
    } finally {
      controller.abort();
      await running;
    }
  });

test('scoped requests keep the final HTTP status available across a slow model selection',
  { timeout: 15_000 }, async t => {
    const f = fixture(t);
    const url = await f.listen({ heartbeatMs: 5000 });
    const headers = { 'Content-Type': 'application/json', 'X-Agy-Scope': 'st-chat' };
    const first = await f.request({}, headers);
    const client = f.entry().client;
    const original = client.request.bind(client);
    client.request = (method, params, timeout) =>
      original(method, params, params.modelId === 'fixture-max' ? 5800 : timeout);
    const req = http.request(url + '/chat/completions', {
      method: 'POST', headers, signal: AbortSignal.timeout(10_000),
    });
    const interim = [];
    req.on('information', info => interim.push(info.statusCode));
    req.end(JSON.stringify({ model: 'fixture-max', messages: [...base, a(first.content), u('二')], stream: true }));
    const [response] = await once(req, 'response');
    const body = [];
    for await (const part of response) body.push(part);
    const json = JSON.parse(Buffer.concat(body).toString('utf8'));
    assert.deepEqual(interim, [102]);
    assert.equal(response.statusCode, 504);
    assert.equal(json.error.code, 'model_selection_failed');
    assert.match(json.error.message, /选模超时/);
    assert.ok(!json.choices);
    assert.equal(f.prompts().length, 1);
    assert.equal(client.currentModel, null);
  });

test('M02: first selection denied, even with inline errors disabled', async t => {
  const f = fixture(t);
  await f.listen({ inlineErrors: false });
  const res = await f.request({ model: 'fixture-high' });
  assertFailure(res, 'model_selection_failed');
  assert.equal(res.status, 502);
  assert.equal(f.prompts().length, 0);
  assert.equal(f.pool.getStats().totals.turns, 0);
  assert.equal(f.pool.getStats().lastTurnMetrics, null);
  const next = await f.request({ messages: [u('重试')] });
  assert.equal(next.finish, 'stop');
  assert.equal(f.prompts().length, 1);
});

test('a model confirmed by session/new needs no extra switch', async t => {
  const f = fixture(t);
  await f.listen();
  const reply = await f.request({ model: 'fixture-default', stream: true });
  assert.equal(reply.finish, 'stop');
  assert.ok(reply.chunks.every(frame => frame.model === 'fixture-default'));
  assert.equal(f.events('session/set_model').length, 0);
  assert.equal(f.prompts()[0].model, reply.model);
  assert.equal(f.pool.getStats().totals.byModel[reply.model].turns, 1);
});

test('use the acknowledged model, including new unlisted models, without redundant RPCs', async t => {
  const f = fixture(t);
  await f.listen();
  const x = await f.request();
  const m2 = [...base, a(x.content), u('二')];
  const y = await f.request({ messages: m2, model: 'fixture-medium', stream: true });
  const z = await f.request({ messages: [...m2, a(y.content), u('三')], model: 'fixture-medium' });
  assert.equal(y.model, 'fixture-medium');
  assert.equal(z.model, y.model);
  assert.deepEqual(f.events('session/set_model').map(e => e.requested), [model, y.model]);
  assert.deepEqual(f.prompts().map(p => p.model), [model, y.model, y.model]);
  assert.equal(f.pool.getStats().totals.byModel[y.model].turns, 2);
});

test('an unanswered switch forces fresh confirmation even when retrying the old model', async t => {
  const f = fixture(t);
  const x = await f.turn();
  const messages = [...base, a(x.text), u('二')];
  const client = f.entry().client;
  const request = client.request.bind(client);
  client.request = (method, params, timeout) =>
    request(method, params, params.modelId === 'fixture-max' ? 150 : timeout);
  await assert.rejects(f.turn(messages, { model: 'fixture-max' }), {
    code: 'model_selection_failed', timedOut: true, lastConfirmedModel: model,
  });
  assert.equal(client.currentModel, null);
  assert.equal(f.prompts().length, 1);
  const y = await f.turn(messages);
  assert.equal(y.model, model);
  assert.equal(f.prompts().at(-1).model, model);
  assert.deepEqual(f.events('session/set_model').map(e => e.requested), [model, 'fixture-max', model]);
});

test('ambiguous or contradictory model confirmations cannot start generation', async t => {
  const f = fixture(t);
  for (const invalid of ['fixture-xhigh', 'fixture-minimal']) {
    await assert.rejects(f.turn(base, { model: invalid }), { code: 'model_selection_failed' });
  }
  assert.equal(f.prompts().length, 0);
});
