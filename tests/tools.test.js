import test from 'node:test';
import assert from 'node:assert/strict';
import { assertFailure, fixture, tool, u } from './helpers.js';

const forced = name => ({ type: 'function', function: { name } });

test('B01: none suppresses even a known wrapper, auto/default never select a normal function', async t => {
  const f = fixture(t);
  await f.listen();
  for (const stream of [false, true]) {
    for (const [choice, def] of [
      ['none', tool('lookup_catalog')], ['none', tool()],
      ['auto', tool('lookup_catalog')], [undefined, tool('lookup_catalog')],
    ]) {
      const res = await f.request({ tools: [def], tool_choice: choice, stream });
      assert.equal(res.finish, 'stop');
      assert.match(res.content, /^回复-/);
      assert.deepEqual(res.calls, []);
    }
  }
});

test('B04: reject unsatisfiable schema and missing or ambiguous explicit choices before prompt', async t => {
  const f = fixture(t);
  await f.listen();
  const multi = tool();
  multi.function.parameters.properties.page = { type: 'integer' };
  multi.function.parameters.required.push('page');
  const missing = tool();
  missing.function.parameters.required = ['unknown'];
  const pattern = tool();
  pattern.function.parameters.properties.text.pattern = '^test$';
  const nullRequired = tool();
  nullRequired.function.parameters.required = null;
  const impossible = tool();
  Object.assign(impossible.function.parameters.properties.text, { minLength: 4, enum: ['ab', 'c'] });
  const contradictory = tool();
  Object.assign(contradictory.function.parameters.properties.text, { const: 'abc', enum: ['other'] });
  const invalidExtra = tool();
  invalidExtra.function.parameters.additionalProperties = 1;
  const complex = tool();
  complex.function.parameters.oneOf = [{}];
  for (const params of [
    { tools: [multi], tool_choice: 'auto' },
    { tools: [nullRequired] }, { tools: [invalidExtra] },
    { tools: [impossible] }, { tools: [contradictory] },
    { tools: [missing] }, { tools: [pattern] }, { tools: [complex] },
    { tools: [tool()], tool_choice: forced('missing') },
    { tools: [tool('lookup_catalog'), tool()], tool_choice: forced('lookup_catalog') },
    { tools: [tool(), multi], tool_choice: forced('submit_story_output') },
    { tools: [tool(), tool('izumi_content')], tool_choice: 'required' },
    { tools: [tool('lookup_catalog')], tool_choice: 'required' },
    { tool_choice: forced('submit_story_output') },
  ]) {
    const result = await f.request(params);
    assertFailure(result, 'unsupported_output_tool');
    assert.equal(result.status, 400);
  }
  assert.equal(f.prompts().length, 0);
  assert.equal(f.starts().length, 0);
  const disabled = await f.request({ tools: [multi], tool_choice: 'none' });
  assert.equal(disabled.finish, 'stop');
});

test('C06: JSON and SSE return one complete, correctly escaped output call', async t => {
  const f = fixture(t);
  await f.listen();
  const selected = tool();
  const text = '第一行\n"引号"\\第二行🚢';
  const properties = selected.function.parameters.properties;
  properties.page = { type: 'integer' };
  properties.text.minLength = properties.text.maxLength = [...text].length;
  properties.text.enum = [text];
  for (const stream of [false, true]) {
    const res = await f.request({
      messages: [u('[escaped]')], tools: [tool('lookup_catalog'), selected], tool_choice: 'auto', stream,
    });
    assert.equal(res.finish, 'tool_calls');
    assert.equal(res.calls.length, 1);
    assert.ok(res.calls[0].id);
    assert.equal(res.calls[0].function.name, 'submit_story_output');
    assert.deepEqual(JSON.parse(res.calls[0].function.arguments), { text });
    if (stream) {
      assert.equal(res.calls[0].index, 0);
      assert.equal(res.chunks.length, 2);
    }
  }
});

test('registered custom output names work for auto and explicit choice, without guessing a tool', async t => {
  const before = process.env.AGY_ACP_OUTPUT_TOOLS;
  process.env.AGY_ACP_OUTPUT_TOOLS = ' story_result,other_output ';
  t.after(() => {
    if (before === undefined) delete process.env.AGY_ACP_OUTPUT_TOOLS;
    else process.env.AGY_ACP_OUTPUT_TOOLS = before;
  });
  const f = fixture(t);
  await f.listen();
  const alias = tool('story_result');
  for (const params of [
    { tools: [alias] }, { tools: [alias], tool_choice: 'required' },
    { tools: [tool(), alias], tool_choice: forced('story_result') },
  ]) {
    const res = await f.request(params);
    assert.equal(res.calls[0].function.name, 'story_result');
    assert.match(JSON.parse(res.calls[0].function.arguments).text, /^回复-/);
  }
});

test('invalid output never commits a turn or produces a partial tool delta', async t => {
  const f = fixture(t);
  await f.listen();
  for (const constraint of [{ maxLength: 1 }, { minLength: 100 }, { const: '其他' }, { enum: ['其他'] }]) {
    const def = tool();
    Object.assign(def.function.parameters.properties.text, constraint);
    const res = await f.request({ stream: true, tools: [def] });
    assertFailure(res, 'invalid_tool_output');
    assert.equal(res.status, 502);
    assert.equal(f.entry().hasCompletedAnyTurn, false);
  }
  assert.equal(f.pool.getStats().totals.turns, 0);
});

test('B02 / C05: inline settings never turn RPC failures into text or tool calls', async t => {
  const runtime = { inlineErrors: true };
  const f = fixture(t);
  await f.listen(runtime);
  for (const inlineErrors of [true, false]) {
    runtime.inlineErrors = inlineErrors;
    for (const stream of [false, true]) {
      for (const tools of [[], [tool()]]) {
        const res = await f.request({ messages: [u('[error]')], stream, tools });
        assertFailure(res);
        assert.equal(res.status, 502);
        assert.ok(!res.content);
        assert.equal(res.chunks, undefined);
      }
    }
  }
  assert.equal(f.pool.getStats().totals.turns, 0);
});
