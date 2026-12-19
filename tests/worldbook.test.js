import test from 'node:test';
import assert from 'node:assert/strict';
import { a, fixture, greeting, sys, u } from './helpers.js';

// Compare the actual session/new and session/prompt messages across complete conversations.
function story(f) {
  const history = [greeting];
  return async (settings, tail = [], opts = {}) => {
    const list = typeof settings === 'string' ? [settings] : settings;
    const user = u('行动' + ((history.length + 1) / 2));
    const reply = await f.turn([...list.map(sys), ...history, user, ...tail.map(sys)], opts);
    if (!reply.failureCode) history.push(user, a(reply.text));
    const system = f.starts().find(e => e.sessionId === reply.sessionId)?.system;
    return { ...reply, system, sent: f.prompts().at(-1).text, metrics: f.pool.getStats().lastTurnMetrics };
  };
}

test('W01: restoring a previous setting replaces the intervening value, including in relaxed history mode', async t => {
  const f = fixture(t, { autoRebuildOnEdit: false });
  const turn = story(f);
  const gold = '玩家当前金币余额为100枚。';
  const silver = '玩家当前金币余额为50枚。';
  await turn(gold);
  const b = await turn(silver);
  const c = await turn(gold);
  assert.ok(b.rebuilt && b.system.includes(silver) && !b.system.includes(gold));
  assert.ok(c.rebuilt && c.system.includes(gold) && !c.system.includes(silver));
  const d = await turn(gold);
  assert.equal(d.sessionId, c.sessionId);
  assert.equal(d.sent, '行动4');
  const sums = f.pool.getStats().totals;
  assert.equal(sums.rebuiltTurns, 2);
  assert.equal(sums.systemCharsSent, f.starts().reduce((sum, s) => sum + s.system.length, 0));
  assert.equal(sums.promptCharsSent, f.prompts().reduce((sum, p) => sum + p.text.length, 0));
  assert.equal(d.metrics.systemCharsSent, 0);
  assert.equal(c.metrics.systemCharsSent, c.system.length);
});

test('W02: a table row deletion and restoration use the full current table, even for duplicate keys', async t => {
  const f = fixture(t);
  const turn = story(f);
  const table = '| 名称 | 数量 |\n| --- | --- |\n| 茶 | 1 |';
  const full = table + '\n| 船票 | 2 |';
  await turn(full);
  const deleted = await turn(table);
  assert.ok(deleted.rebuilt && deleted.system.includes(table) && !deleted.system.includes('船票'));
  assert.ok((await turn(full)).system.includes(full));
  const duplicate = full + '\n| 船票 | 3 |';
  assert.ok((await turn(duplicate)).system.includes(duplicate));
  assert.ok(!(await turn(full)).system.includes('| 船票 | 3 |'));
});

test('W03: short instructions and seven/eight digits are delivered; duplicate suffixes remain ordered', async t => {
  const f = fixture(t);
  const turn = story(f);
  await turn([]);
  const short = await turn('门已关闭');
  assert.ok(short.reused && short.sent.includes('门已关闭'));
  for (const v of ['1234567', '12345678']) {
    const r = await turn(v);
    assert.ok(r.rebuilt && r.system.includes(v));
  }
  const add = await turn(['12345678', '门已关闭', '门已关闭', '7']);
  assert.ok(add.reused && /门已关闭\s+门已关闭\s+7/.test(add.sent) && !add.sent.includes('12345678'));
  assert.equal((await turn(['12345678', '门已关闭', '门已关闭', '7'])).sent, '行动6');
  const remove = await turn(['12345678', '门已关闭', '7']);
  assert.ok(remove.rebuilt);
  assert.equal(remove.system.split('门已关闭').length, 2);
});

test('W04: dates and times in the final system text are significant', async t => {
  const turn = story(fixture(t));
  await turn('列车发车时间为 08:15');
  for (const v of ['列车发车时间为 09:30', '发车日期 2026-12-19', '发车日期 2026-12-20']) {
    const r = await turn(v);
    assert.ok(r.rebuilt && r.system.includes(v));
  }
});

test('W05: the last rule disappearing and coming back is observable', async t => {
  const turn = story(fixture(t));
  const rule = '本轮角色必须携带船票。';
  await turn(rule);
  const cleared = await turn([]);
  assert.ok(cleared.rebuilt && !cleared.system.includes(rule));
  const restored = await turn(rule);
  assert.ok(restored.reused && restored.sent.includes(rule));
  assert.equal((await turn(rule)).sent, '行动4');
});

test('order, duplicates and positions matter, but a fixed tail after the latest user stays stable', async t => {
  const turn = story(fixture(t));
  await turn(['甲', '乙']);
  assert.ok((await turn(['乙', '甲'])).rebuilt);
  assert.ok((await turn(['乙'], ['甲'])).rebuilt);
  assert.equal((await turn(['乙'], ['甲'])).sent, '行动4');
  assert.ok((await turn(['乙', '甲'])).rebuilt);
  const add = await turn(['乙', '甲\r\n\r\n乙']);
  assert.ok(add.reused && add.sent.includes('乙') && !add.sent.includes('甲'));
});

const huge = prefix => Array.from({ length: 6 }, (_, i) => (prefix + i + '-').padEnd(3500, String(i))).join('\n\n');

test('W06: superseding a partial batch discards its unsent tail and any earlier settings', async t => {
  const f = fixture(t);
  const turn = story(f);
  await turn([]);
  await turn(huge('A'));
  const partial = await turn(huge('B'));
  assert.ok(partial.reused && partial.sent.includes('替换') && !partial.sent.includes('B5-'));
  assert.ok(partial.metrics.deferredChars >= 3500 && partial.metrics.deltaChars <= 20000);
  const next = await turn('短指令');
  assert.ok(next.rebuilt && next.system.includes('短指令') && !/B\d-/.test(next.system + next.sent));
  assert.equal(next.metrics.deferredChars, 0);
  assert.equal((await turn('短指令')).sent, '行动5');
});

test('W06: a failed partial delivery does not advance the successful snapshot or its counters', async t => {
  const f = fixture(t);
  const turn = story(f);
  await turn([]);
  await turn(huge('A'));
  const previous = structuredClone(f.pool.getStats().lastTurnMetrics);
  const initial = structuredClone(f.entry().systemSnapshot);
  assert.ok(initial?.length);
  const target = huge('B').replace('B0-', '[cancel]');
  assert.equal((await turn(target)).failureCode, 'prompt_cancelled');
  assert.deepEqual(f.entry().systemSnapshot, initial);
  assert.equal(f.entry().pendingWorldbook, null);
  assert.ok(!f.pool.getStats().warnings.some(w => w.code === 'worldbook_delta_batched'));
  assert.deepEqual(f.pool.getStats().lastTurnMetrics, previous);
  const retry = await turn(huge('B'));
  assert.ok(retry.rebuilt && retry.system.includes(huge('B')));
});

test('W06: repeated long paragraphs and non-BMP text are reassembled exactly without splitting surrogates', async t => {
  const f = fixture(t);
  const turn = story(f);
  await turn([]);
  await turn(huge('A'));
  const text = '🚢'.repeat(11000) + '\n\n' + '同段\n\n'.repeat(5000) + '尾段';
  const setting = '首' + text;
  let payload = '';
  for (let i = 0; i < 5; i++) {
    const r = await turn(setting);
    assert.ok(r.reused);
    const { deltaChars, deferredChars } = r.metrics;
    assert.ok(deltaChars > 0 && deltaChars <= 20000);
    const offset = r.sent.indexOf('\n') + 1;
    const part = r.sent.slice(offset, offset + deltaChars);
    assert.equal(part, setting.slice(payload.length, payload.length + deltaChars));
    assert.ok(!part.includes('\uFFFD'));
    payload += part;
    assert.equal(deferredChars, setting.length - payload.length);
    if (!deferredChars) break;
  }
  assert.equal(payload.length, setting.length);
  assert.equal((await turn(setting)).metrics.deltaChars, 0);
});

test('W06: an exact-limit append fits, a larger append rebuilds, and another append keeps its prefix', async t => {
  const f = fixture(t);
  const turn = story(f);
  const limit = '甲'.repeat(20000);
  const over = '乙'.repeat(20001);
  await turn([]);
  const exact = await turn(limit);
  assert.ok(exact.reused && exact.sent.includes(limit));
  const full = await turn([limit, over]);
  assert.ok(full.rebuilt && full.system.includes(over));
  const pending = await turn([limit, over, huge('C')]);
  assert.ok(pending.reused && pending.sent.includes('C4-') && !pending.sent.includes('C5-'));
  assert.doesNotMatch(pending.sent, /替换|甲|乙/);
  assert.equal(f.pool.getStats().sessions[0].deferredChars, 3500);
  const rest = await turn([limit, over, huge('C')]);
  assert.deepEqual(rest.sent.match(/C\d-/g), ['C5-']);
  assert.equal(f.pool.getStats().sessions[0].deferredChars, 0);
  assert.equal((await turn([limit, over, huge('C')])).sent, '行动6');
});

test('an in-flight setting change cannot reinterpret a strict turn as legacy or overwrite pending state', async t => {
  const f = fixture(t);
  const turn = story(f);
  await turn('甲');
  const second = await turn(['甲', '乙'], [], { onStart: () => f.pool.updateConfig({ worldbookMode: 'legacy' }) });
  assert.ok(second.reused && second.sent.includes('乙'));
  assert.equal(f.entry().syncMode, 'strict');
  const third = await turn(['甲', '乙']);
  assert.ok(third.rebuilt && third.system.includes('甲\n乙'));
  assert.equal(f.entry().syncMode, 'legacy');
});

test('explicit legacy mode, disabling sync and re-enabling strict sync cannot seed a false snapshot', async t => {
  const f = fixture(t, { worldbookMode: 'legacy' });
  const turn = story(f);
  const rule = '旧模式的固定设定文本。';
  await turn(rule);
  assert.equal((await turn([])).sent, '行动2');
  assert.equal(f.starts().length, 1);
  f.pool.updateConfig({ worldbookMode: 'strict' });
  const strict = await turn([]);
  assert.ok(strict.rebuilt && !strict.system.includes(rule));
  f.pool.updateConfig({ injectWorldbookDelta: false });
  const paused = await turn(rule);
  assert.ok(paused.reused && !paused.sent.includes(rule));
  f.pool.updateConfig({ injectWorldbookDelta: true, worldbookMode: 'invalid' });
  assert.equal(f.pool.getStats().worldbookMode, 'strict');
  const resumed = await turn(rule);
  assert.ok(resumed.system.includes(rule) || resumed.sent.includes(rule));
});
