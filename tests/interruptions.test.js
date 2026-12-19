import test from 'node:test';
import assert from 'node:assert/strict';
import { a, assertFailure, base, fixture, model, sys, tool, u } from './helpers.js';

const setting = '世界书新增：南站封闭。';

function snapshot(entry) {
  return structuredClone({
    lastPlayerUserText: entry.lastPlayerUserText,
    lastPromptBodyText: entry.lastPromptBodyText,
    prevNonSystemSeq: entry.prevNonSystemSeq,
    lastGeneratedReplyCoreHash: entry.lastGeneratedReplyCoreHash,
    lastGeneratedReplyAnchors: entry.lastGeneratedReplyAnchors,
    lastChatAssistantCount: entry.lastChatAssistantCount,
    knownParagraphHashes: entry.knownParagraphHashes,
    lastUsage: entry.lastUsage,
    turnCount: entry.turnCount,
  });
}

for (const [name, input, code] of [
  ['T01 timeout', '[partial]', 'prompt_timeout'],
  ['T02 client cancellation', '[partial]', 'prompt_cancelled'],
  ['T04 empty output', '[empty]', 'empty_reply'],
  ['thought-only output', '[thought]', 'empty_reply'],
  ['remote cancellation', '[cancel]', 'prompt_cancelled'],
  ['refusal after text', '[refuse]', 'incomplete_reply'],
  ['missing completion reason', '[no-stop]', 'incomplete_reply'],
  ['RPC failure after text', '[late-error]', 'ACP_RPC_ERROR'],
]) {
  test(name + ' preserves the last success and forces a clean retry', async t => {
    const f = fixture(t, {
      turnTimeoutMs: 750, includeThoughts: true, autoRebuildOnRewind: false, keepCacheOnReroll: true,
    });
    const first = await f.turn();
    const before = snapshot(f.entry());
    const history = [sys(setting), ...base, a(first.text)];
    const controller = new AbortController();
    const turn = f.turn([...history, u(input)], {
      signal: controller.signal,
      onChunk: () => { if (name.startsWith('T02')) controller.abort(); },
    });
    if (code === 'ACP_RPC_ERROR') {
      await assert.rejects(turn, { code });
    } else {
      const result = await turn;
      assert.equal(result.failureCode, code);
      assert.equal(result.finishReason, null);
      if (input === '[partial]') {
        assert.equal(result.text, '半段回复');
        assert.equal(result.timedOut, name.startsWith('T01'));
        assert.equal(f.events('session/cancel').length, 1);
      }
    }
    assert.deepEqual(snapshot(f.entry()), before);
    assert.equal(f.entry().lastTurnWasAborted, true);
    assert.equal(f.pool.getStats().totals.byModel[model].turns, 1);
    assert.match(f.prompts()[1].text, /南站封闭/);
    const retry = await f.turn([...history, u('再试')]);
    assert.ok(retry.rebuilt && !retry.reused);
    assert.notEqual(retry.sessionId, first.sessionId);
    assert.equal(f.starts().length, 2);
    assert.ok(f.starts()[1].system.includes(setting));
    assert.ok(f.starts()[1].system.includes(first.text));
    assert.ok(!f.starts()[1].system.includes('半段回复'));
    assert.equal(f.prompts()[2].text, '再试');
    assert.equal(f.entry().knownParagraphHashes.size, 1);
    assert.equal(f.entry().lastTurnWasAborted, false);
  });
}

test('a failed first turn has no prefilled state and a retained partial is replayed only from input', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  const result = await f.turn([sys(setting), ...base], {
    signal: controller.signal, onChunk: () => controller.abort(),
  });
  assert.equal(result.failureCode, 'prompt_cancelled');
  const entry = f.entry();
  assert.equal(entry.knownParagraphHashes.size, 0);
  assert.equal(entry.lastPlayerUserText, null);
  assert.equal(entry.lastGeneratedReplyCoreHash, null);
  assert.equal(entry.prevNonSystemSeq, null);
  assert.equal(entry.hasCompletedAnyTurn, false);
  assert.equal(entry.turnCount, 0);
  const retry = await f.turn([...base, a('用户保留的半段'), u('请接着写')]);
  assert.ok(retry.rebuilt);
  assert.match(f.starts()[1].system, /用户保留的半段/);
  assert.ok(!f.starts()[1].system.includes(setting));
});

test('cancellation before prompt dispatch consumes no generation', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  const res = await f.turn(base, { signal: controller.signal, onStart: () => controller.abort() });
  assert.equal(res.failureCode, 'prompt_cancelled');
  assert.equal(f.prompts().length, 0);
  const queued = await f.turn(base, { signal: controller.signal });
  assert.equal(queued.failureCode, 'prompt_cancelled');
  assert.equal(f.starts().length, 1);
});

test('T03: no tool output on timeout, cancellation, length limit, empty replies or late errors', async t => {
  const f = fixture(t, { turnTimeoutMs: 500 });
  await f.listen({ inlineErrors: false });
  for (const stream of [true, false]) {
    for (const [input, code] of [
      ['[partial]', 'prompt_timeout'], ['[cancel]', 'prompt_cancelled'],
      ['[length]', 'invalid_tool_output'], ['[empty]', 'empty_reply'], ['[late-error]', 'ACP_RPC_ERROR'],
    ]) {
      const res = await f.request({ stream, tools: [tool()], messages: [u(input)] });
      assertFailure(res, code);
      assert.ok(!res.content);
      assert.ok(!res.raw.includes('半段回复'));
      assert.ok(!res.raw.includes('submit_story_output'));
      assert.equal(res.status, code === 'prompt_timeout' ? 504 : 502);
    }
  }
  assert.equal(f.pool.getStats().totals.turns, 0);
});

test('a tool timeout after a heartbeat returns only an SSE error and DONE', async t => {
  const f = fixture(t, { turnTimeoutMs: 5700 });
  await f.listen({ heartbeatMs: 5000 });
  const result = await f.request({ stream: true, tools: [tool()], messages: [u('[partial]')] });
  assert.equal(result.status, 200);
  assert.match(result.raw, /^: keep-alive\n\n/);
  assertFailure(result, 'prompt_timeout');
  assert.deepEqual(result.chunks, [{ error: result.error }]);
  assert.equal(f.entry().hasCompletedAnyTurn, false);
  assert.equal(f.entry().lastTurnWasAborted, true);
});

test('text deltas stay live, end with an incomplete error on timeout, and allow max_tokens', async t => {
  const f = fixture(t, { turnTimeoutMs: 600 });
  await f.listen();
  const res = await f.request({ stream: true, messages: [base[0], u('[partial]')] });
  assertFailure(res, 'prompt_timeout');
  assert.equal(res.content, '半段回复');
  assert.match(res.chunks.at(-1).error.message, /未完成/);
  const limited = await f.request({ stream: true, messages: [base[0], u('[length]')] });
  assert.equal(limited.finish, 'length');
  assert.ok(limited.content && !limited.error);
  assert.equal(f.entry().lastTurnWasAborted, false);
  assert.equal(f.pool.getStats().totals.turns, 1);
});
