import test from 'node:test';
import assert from 'node:assert/strict';
import { computeChatKey } from '../sessions.js';
import { a, assertFailure, base, fixture, greeting, model, sys, u } from './helpers.js';

test('C01 / C02: normal continuation reuses, default reroll and a new first turn rebuild', async t => {
  const f = fixture(t);
  const first = await f.turn();
  const next = [...base, a(first.text), u('继续')];
  const second = await f.turn(next);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(f.prompts()[1].text, '继续');
  const reroll = await f.turn(next);
  const fresh = await f.turn([greeting, u('改走西边')]);
  assert.ok(reroll.rebuilt && fresh.rebuilt);
  assert.notEqual(second.sessionId, reroll.sessionId);
  assert.notEqual(fresh.sessionId, reroll.sessionId);
});

test('H01: a shared greeting cannot identify a different longer story even with rewind disabled', async t => {
  const f = fixture(t, { autoRebuildOnRewind: false });
  const alpha = [greeting, u('甲线：乘船出发')];
  const beta = [greeting, u('乙线：乘车出发'), a('车到西站。'), u('请继续乙线')];
  assert.equal(computeChatKey(alpha), computeChatKey(beta));
  const x = await f.turn(alpha);
  const y = await f.turn(beta);
  assert.notEqual(x.sessionId, y.sessionId);
  assert.ok(y.rebuilt);
  assert.match(f.starts()[1].system, /乘车出发[\s\S]*车到西站/);
  assert.doesNotMatch(f.starts()[1].system, /乘船出发/);
  assert.equal(f.prompts()[1].text, '请继续乙线');
});

test('H02 / C03: strict mode compares user and assistant text, even when a core anchor is unchanged', async t => {
  const f = fixture(t, { autoRebuildOnEdit: true, autoRebuildOnRewind: false });
  const options = { scope: 'chat-A' };
  const x = await f.turn(base, options);
  const edited = x.text + '<details>新增剧情</details>';
  const second = [...base, a(edited), u('之后呢')];
  const y = await f.turn(second, options);
  assert.ok(y.rebuilt);
  assert.ok(f.starts()[1].system.includes(edited));
  const third = [greeting, u('改写后的第一步'), ...second.slice(2), a(y.text), u('再往后呢')];
  const z = await f.turn(third, options);
  assert.ok(z.rebuilt);
  assert.match(f.starts()[2].system, /改写后的第一步/);
  const fourth = [...third, a(z.text), u('结局')];
  fourth[2] = a('又修改了前面一楼。');
  assert.ok((await f.turn(fourth, options)).rebuilt);
  assert.match(f.starts()[3].system, /又修改了前面一楼/);
});

test('H03: a hidden opening with the actual previous answer keeps its lane', async t => {
  const f = fixture(t, { autoRebuildOnEdit: true });
  const first = await f.turn();
  const visible = [a(first.text), u('继续航行')];
  assert.notEqual(computeChatKey(base), computeChatKey(visible));
  const next = await f.turn(visible);
  assert.equal(next.sessionId, first.sessionId);
  assert.ok(next.reused);
  assert.equal(f.prompts()[1].text, '继续航行');
});

test('H04: keepCacheOnReroll requires identical settings and dialogue, including time and position', async t => {
  const f = fixture(t, { keepCacheOnReroll: true, autoRebuildOnEdit: true });
  const first = [sys('发车时间 08:15'), ...base];
  const second = [sys('发车时间 09:30'), ...base];
  await f.turn(first);
  assert.ok((await f.turn(first)).reused);
  assert.match(f.prompts()[1].text, /重Roll/);
  assert.ok((await f.turn(second)).rebuilt);
  assert.match(f.starts()[1].system, /09:30/);
  assert.doesNotMatch(f.prompts()[2].text, /重Roll/);
  assert.ok((await f.turn([...base, second[0]])).rebuilt);
  assert.ok((await f.turn(base)).rebuilt);
});

test('separate explicit scopes never inherit each other or legacy windows (both HTTP modes)', async t => {
  const f = fixture(t);
  await f.listen();
  const alpha = { 'X-Agy-Scope': 'branch-a' };
  const beta = { 'X-Agy-Scope': 'branch-b' };
  const x = await f.request({}, alpha);
  const history = [...base, a(x.content), u('下船')];
  const branch = await f.request({ messages: history, stream: true }, beta);
  const original = await f.request({ messages: history, stream: true }, alpha);
  await f.request({ messages: [a(original.content), u('隐藏首楼')] });
  await f.request({ messages: [a(branch.content), u('隐藏首楼')] }, beta);
  const events = f.prompts();
  assert.deepEqual(events.map(p => p.sessionId), ['S1', 'S2', 'S1', 'S3', 'S2']);
  assert.equal(f.starts().length, 3);
  assert.equal(f.pool.getStats().activeSessions, 3);
  assert.ok(f.pool.getStats().sessions.every(s => !s.chatKey.includes('branch-')));
  const invalid = await f.request({}, { 'X-Agy-Scope': 'not valid' });
  assertFailure(invalid, 'invalid_scope');
  assert.equal(invalid.status, 400);
});

test('scoped turns share one queue only for the same chat, including after a window shift', async t => {
  const f = fixture(t);
  const x = await f.turn(base, { scope: 'chat-a' });
  const next = [a(x.text), u('下一步')];
  const p1 = f.turn(next, { scope: 'chat-a' });
  const p2 = f.turn(next, { scope: 'chat-b' });
  const p3 = f.turn(next, { scope: 'chat-a' });
  assert.equal(f.pool.getStats().queuedChats, 2);
  assert.ok(f.pool.chatQueues.has(x.chatKey));
  const [y, z, reroll] = await Promise.all([p1, p2, p3]);
  assert.equal(y.sessionId, x.sessionId);
  assert.equal(y.chatKey, reroll.chatKey);
  assert.notEqual(y.chatKey, z.chatKey);
  assert.notEqual(y.sessionId, z.sessionId);
  assert.equal(reroll.rebuilt, true);
  await f.pool.resetSessions(z.chatKey);
  assert.deepEqual(f.pool.getStats().sessions.map(s => s.chatKey), [x.chatKey]);
});

test('legacy history checks the previous user even if two stories have identical reply text', async t => {
  const f = fixture(t);
  const x = await f.turn();
  const y = await f.turn([greeting, u('走另一条路'), a(x.text), u('然后呢')]);
  assert.ok(y.rebuilt);
  assert.match(f.starts()[1].system, /走另一条路/);
});

test('scoped relaxed mode still recognizes filtered assistant markup', async t => {
  const f = fixture(t);
  const x = await f.turn(base, { scope: 'a' });
  const y = await f.turn([...base, a('<story>' + x.text + '</story>'), u('下一步')], { scope: 'a' });
  assert.equal(y.sessionId, x.sessionId);
  assert.equal(f.prompts()[1].text, '下一步');
});

test('switching back to a model only bridges verified intervening turns once', async t => {
  const f = fixture(t, { autoRebuildOnEdit: true });
  const scope = 'same-chat';
  const x = await f.turn(base, { scope, model });
  const next = [...base, a(x.text), u('副模型接手')];
  const y = await f.turn(next, { scope, model: 'other-medium' });
  const third = [...next, a(y.text), u('回到主模型')];
  const z = await f.turn(third, { scope, model });
  assert.equal(z.sessionId, x.sessionId);
  const synced = f.prompts()[2].text;
  assert.ok(synced.includes(y.text) && synced.includes('副模型接手') && synced.endsWith('回到主模型'));
  assert.ok(!synced.includes(x.text));
  await f.turn([...third, a(z.text), u('继续')], { scope, model });
  assert.equal(f.prompts()[3].text, '继续');
});

test('C04 / W06: stable settings deduplicate and oversize batches still drain in order', async t => {
  const f = fixture(t);
  const make = prefix => Array.from({ length: 6 }, (_, i) => (prefix + i + '-').padEnd(3500, String(i))).join('\n\n');
  const hugeA = make('A');
  const hugeB = make('B');
  const history = [greeting];
  const fixed = '固定内容：此处为北站。';
  const extra = '新增内容：火车将在西站停靠。';
  const settings = [fixed, fixed, fixed + '\n\n' + extra, fixed + '\n\n' + extra, hugeA, hugeB, hugeB, hugeB];
  for (const [index, setting] of settings.entries()) {
    history.push(u('行动' + index));
    const reply = await f.turn([sys(setting), ...history]);
    history.push(a(reply.text));
  }
  const sent = f.prompts().map(p => p.text);
  assert.equal(sent[1], '行动1');
  assert.ok(sent[2].includes(extra) && !sent[2].includes(fixed));
  assert.equal(sent[3], '行动3');
  assert.equal(f.starts().length, 2);
  assert.ok(f.starts()[1].system.includes(hugeA));
  assert.deepEqual(sent.slice(5).map(text => text.match(/B\d-/g) || []), [['B0-', 'B1-', 'B2-', 'B3-', 'B4-'], ['B5-'], []]);
});
