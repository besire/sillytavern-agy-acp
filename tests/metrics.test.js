import assert from 'node:assert/strict';
import test from 'node:test';
import { a, base, fixture, greeting, model, sys, u } from './helpers.js';

test('P01: a new session reports role/position mapping without exposing the preset or dialogue', async t => {
  const f = fixture(t);
  const messages = [sys('首条设定'), greeting, u('请给我一杯茶'), sys('仅用中文回复。')];
  await f.turn(messages);
  assert.equal(f.starts()[0].system,
    '首条设定\n仅用中文回复。\n\n<prior_conversation_history>\nAssistant: 欢迎来到码头。\n</prior_conversation_history>');
  assert.equal(f.prompts()[0].text, '请给我一杯茶');
  const layout = f.pool.getStats().lastTurnMetrics.layout;
  assert.deepEqual(layout, {
    input: ['1 system', '2 assistant', '3 user', '4 system'], system: [1, 4, 2], prompt: [3],
  });
  assert.doesNotMatch(JSON.stringify(f.pool.getStats()), /仅用中文|首条设定|一杯茶|码头/);
});

test('P01: grouping system segments keeps original message numbers across skipped and merged inputs', async t => {
  const f = fixture(t);
  await f.turn([sys('A'), { role: 'tool', content: 'omit' }, sys('B'), greeting, u('C'), u('D')]);
  const first = f.pool.getStats().lastTurnMetrics;
  assert.deepEqual(first.layout.system, [1, 3, 4]);
  assert.deepEqual(first.layout.prompt, [5, 6]);
  assert.equal(f.prompts()[0].text, 'C\n\nD');
  await f.turn([u('首段'.repeat(2200) + '\n\n' + '末'.repeat(450))]);
  const merged = f.pool.getStats().lastTurnMetrics;
  assert.deepEqual(merged.layout.system, [1]);
  assert.deepEqual(merged.layout.prompt, [1]);
  assert.equal(merged.systemCharsSent, 4400);
  assert.equal(merged.promptCharsSent, 450);
});

test('P01: cap the public layout of long imports without truncating the ACP input', async t => {
  const f = fixture(t);
  const settings = Array.from({ length: 55 }, (_, i) => sys('规则' + i));
  await f.turn([...settings, ...base]);
  const layout = f.pool.getStats().lastTurnMetrics.layout;
  assert.equal(layout.input.length, 49);
  assert.equal(layout.input[24], '…');
  assert.equal(layout.input.at(-1), '57 user');
  assert.equal(layout.system.at(-1), 56);
  assert.equal(layout.system[24], '…');
  assert.ok(f.starts()[0].system.includes('规则24'));
});

test('B03: only text reaches ACP, with explicit limitations for pictures, sampling and multiple candidates', async t => {
  const f = fixture(t);
  await f.listen();
  const input = [u([{ type: 'text', text: '描述图片' },
    { type: 'image_url', image_url: { url: 'https://example.invalid/synthetic.png' } }])];
  const params = { temperature: 0, top_p: 0.32, max_tokens: 17, n: 2, stop: ['example-stop'] };
  for (const stream of [false, true]) {
    const result = await f.request({ messages: input, stream, ...params });
    assert.equal(result.status, 200);
    if (!stream) assert.equal(result.json.choices.length, 1);
    else assert.ok(result.chunks.every(c => c.choices.length === 1 && c.choices[0].index === 0));
    const p = f.prompts().at(-1);
    assert.deepEqual(p.keys, ['prompt', 'sessionId']);
    assert.deepEqual(p.parts, ['text']);
    assert.equal(p.text, '描述图片');
  }
  const warnings = f.pool.getStats().warnings;
  assert.equal(warnings.filter(w => w.code === 'images_ignored').length, 1);
  assert.ok(warnings.some(w => w.code === 'single_candidate'));
  const ignored = warnings.find(w => w.code === 'parameters_ignored');
  for (const name of ['temperature', 'top_p', 'max_tokens', 'stop']) assert.ok(ignored?.message.includes(name));
  assert.doesNotMatch(JSON.stringify(warnings), /example\.invalid|example-stop|描述图片/);
  f.pool.clearWarnings();
  await f.request({ n: 1 });
  assert.deepEqual(f.pool.getStats().warnings, []);
});

test('B03: an image-only user turn must not silently submit a stale text prompt', async t => {
  const f = fixture(t);
  await f.listen();
  for (const stream of [false, true]) {
    const reply = await f.request({ stream, messages: [
      ...base, a('旧对话'), u([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AB' } }]), sys('尾部指令'),
    ] });
    assert.equal(reply.status, 400);
    assert.equal(reply.error.code, 'image_text_required');
    assert.match(reply.error.message, /图片/);
  }
  assert.equal(f.starts().length, 0);
});

test('Q01: count requests, successes and usage-bearing turns separately; do not reuse stale usage', async t => {
  const f = fixture(t);
  await f.listen();
  const first = await f.request();
  assert.equal(first.json.usage.total_tokens, 26);
  const second = await f.request({ messages: [...base, a(first.content), u('[no-usage]')] });
  assert.ok(second.content && second.json.usage == null);
  const stats = f.pool.getStats();
  assert.equal(stats.sessions[0].turnCount, 2);
  assert.equal(stats.sessions[0].lastUsage, null);
  assert.equal(stats.totals.requests, 2);
  assert.equal(stats.totals.turns, 2);
  assert.equal(stats.totals.usageTurns, 1);
  assert.equal(stats.totals.reusedTurns, 1);
  assert.equal(stats.totals.totalTokens, 26);
  assert.equal(stats.totals.byModel[model].turns, 2);
  assert.equal(stats.totals.byModel[model].usageTurns, 1);
  assert.equal(stats.lastTurnMetrics.turn, 2);
  assert.equal(stats.lastTurnMetrics.reused, true);
  assert.equal(stats.lastTurnMetrics.hasUsage, false);
  for (const key of ['inputTokens', 'outputTokens', 'thoughtTokens', 'cachedReadTokens', 'cacheHitPercent']) {
    assert.equal(stats.lastTurnMetrics[key], null, key);
  }
  assert.equal(stats.lastUsageMetrics.turn, 1);
  assert.equal(stats.lastUsageMetrics.cacheHitPercent, 23.5);
  await f.request({ model: 'fixture-high' });
  await f.turn(base, { signal: AbortSignal.abort() });
  const after = f.pool.getStats();
  assert.equal(after.totals.requests, 4);
  assert.equal(after.totals.turns, 2);
  assert.equal(after.lastTurnMetrics.turn, 2);
  assert.equal(after.lastUsageMetrics.turn, 1);
});

test('Q01: a partial usage report does not imply zero input or a known total', async t => {
  const f = fixture(t);
  await f.listen();
  const reply = await f.request({ messages: [u('[partial-usage]')] });
  assert.deepEqual(reply.json.usage, { prompt_tokens: null, completion_tokens: 4, total_tokens: null });
  const { totals, lastTurnMetrics } = f.pool.getStats();
  assert.equal(totals.usageTurns, 1);
  assert.deepEqual(totals.reportedFields, { outputTokens: 1 });
  assert.equal(lastTurnMetrics.cacheHitPercent, null);
  assert.equal(lastTurnMetrics.inputTokens, null);
  assert.equal(lastTurnMetrics.totalTokens, null);
});

test('Q01: empty metadata is unavailable and a reported zero is a real value', async t => {
  const f = fixture(t);
  await f.listen();
  const reply = await f.request({ messages: [u('[blank-usage]')] });
  assert.ok(reply.content && reply.json.usage == null);
  assert.equal(f.pool.getStats().lastUsageMetrics, null);
  const zero = await f.request({ messages: [u('[zero-usage]')] });
  assert.equal(zero.json.usage.completion_tokens, 0);
  const stats = f.pool.getStats();
  assert.equal(stats.totals.usageTurns, 1);
  assert.equal(stats.totals.turns, 2);
  assert.equal(stats.lastUsageMetrics.turn, 2);
  assert.equal(stats.lastTurnMetrics.cacheHitPercent, 0);
});
