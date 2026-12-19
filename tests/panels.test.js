import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';
import { createDashboardHandler } from '../dashboard.js';

// Execute both shipped scripts. The DOM fixture only captures rendered labels and bindings.
async function render({ cacheHitPercent, buckets }) {
  const elements = new Map();
  function getElementById(id) {
    if (!elements.has(id)) elements.set(id, {
      style: {}, classList: { toggle() {} }, addEventListener() {}, querySelectorAll: () => [],
    });
    return elements.get(id);
  }
  const reported = cacheHitPercent != null;
  const quota = { ok: true, groups: [{ name: 'Gemini Models', buckets }] };
  const status = {
    running: true, quota, config: { worldbookMode: 'strict' },
    pool: {
      lastTurnMetrics: {
        turn: 4, hasUsage: reported, cacheHitPercent, reused: true,
        systemCharsSent: 0, promptCharsSent: 9, deltaChars: 0, deferredChars: 0,
        layout: { input: ['1 system', '2 user', '3 system'], system: [1, 3], prompt: [2] },
      },
      lastUsageMetrics: { turn: reported ? 4 : 3, cacheHitPercent: reported ? cacheHitPercent : 88 },
      totals: { requests: 5, turns: 4, usageTurns: reported ? 4 : 3, reusedTurns: 1, rebuiltTurns: 2,
        cachedReadTokens: 7, inputTokens: 12, outputTokens: 9 },
    },
  };
  const env = {
    window: { jQuery: ready => ready() }, document: { getElementById, querySelectorAll: () => [] },
    fetch: async url => ({ ok: true, json: async () => url.includes('/quota') ? quota : status }),
    setInterval() {},
  };
  const extension = fs.readFileSync(new URL('../ui/index.js', import.meta.url), 'utf8');
  vm.runInNewContext(extension, { ...env });
  const handler = createDashboardHandler({ host: '127.0.0.1', port: 8770, version: 'fixture' });
  let html;
  await handler({}, { writeHead() {}, end(value) { html = value; } }, 'GET', '/');
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], { ...env });
  await setImmediate();
  return getElementById;
}

test('Q01: both panels and the chat bar show missing usage with its last known turn, not stale percentages', async () => {
  const el = await render({ cacheHitPercent: null, buckets: [] });
  assert.match(el('agy-acp-stats-box').innerHTML, /5 \/ 4 \/ 3/);
  assert.match(el('agy-acp-stats-box').innerHTML, /第 4 轮缓存命中率.*未提供/);
  assert.match(el('agy-acp-chat-bar').innerHTML, /缓存 未提供/);
  assert.doesNotMatch(el('agy-acp-chat-bar').innerHTML, /88%|0%|null%/);
  assert.equal(el('val-cache').textContent, '未提供');
  assert.equal(el('val-counts').textContent, '5 / 4 / 3');
  for (const id of ['val-turn', 'agy-acp-turn-detail']) assert.match(el(id).textContent, /最近有用量的是第 3 轮/);
  for (const id of ['val-layout', 'agy-acp-turn-layout']) {
    assert.match(el(id).textContent, /1 system → 2 user → 3 system\n建会话  1 → 3\n首次提问  2/);
  }
  for (const id of ['cfg-wb-strict', 'agy-acp-wb-strict']) assert.equal(el(id).checked, true);
  for (const id of ['quota-box', 'agy-acp-quota-box']) assert.match(el(id).innerHTML, /未提供剩余百分比/);
});

test('Q01: measured zero and an unavailable quota bucket remain distinct on both panels', async () => {
  const el = await render({ cacheHitPercent: 0, buckets: [
    { window: '5h', remainingPercent: 0 }, { window: 'weekly', remainingPercent: null },
  ] });
  assert.match(el('agy-acp-chat-bar').innerHTML, /缓存 [^]*>0%/);
  assert.equal(el('val-cache').textContent, '0%');
  for (const id of ['quota-box', 'agy-acp-quota-box']) {
    assert.match(el(id).innerHTML, /未提供/);
    assert.match(el(id).innerHTML, /width:0%/);
    assert.doesNotMatch(el(id).innerHTML, /width:100%|null%/);
  }
});
