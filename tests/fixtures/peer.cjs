// Isolated ACP peer. It only reads synthetic requests on stdin.
const fs = require('node:fs');
const readline = require('node:readline');
const { TRACE, SESSION_ID: sessionId } = process.env;
let model = 'fixture-default';
let pendingId;
let turn = 0;

function record(event, fields = {}) {
  fs.appendFileSync(TRACE, JSON.stringify({ sessionId, event, ...fields }) + '\n');
}
function send(fields) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n');
}
function chunk(text, sessionUpdate = 'agent_message_chunk') {
  send({ method: 'session/update', params: { sessionId, update: {
    sessionUpdate, content: { type: 'text', text },
  } } });
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const ok = result => send({ id, result });
  const fail = message => send({ id, error: { code: -32603, message } });

  if (method === 'initialize') {
    return ok({ protocolVersion: 1, _meta: { antigravity: { systemPrompt: { append: true } } } });
  }
  if (method === 'session/new') {
    record(method, { system: params._meta?.antigravity?.systemPrompt?.append ?? '' });
    return ok({ sessionId, models: { currentModelId: model, availableModels: [{ modelId: 'fixture-low' }] } });
  }
  if (method === 'session/set_model') {
    record(method, { requested: params.modelId });
    if (params.modelId === 'fixture-high') return fail('fixture: model rejected');
    if (params.modelId === 'fixture-xhigh') return ok({ currentModelId: model });
    if (params.modelId === 'fixture-minimal') return ok(null);
    model = params.modelId;
    // The remote side changes model, but never acknowledges this request.
    if (model === 'fixture-max') return;
    return ok({});
  }
  if (method === 'session/prompt') {
    const text = params.prompt[0].text;
    record(method, { model, text, parts: params.prompt.map(part => part.type), keys: Object.keys(params).sort() });
    turn++;
    if (text.includes('[error]')) return fail('fixture: prompt failed');
    if (text.includes('[partial]')) {
      pendingId = id;
      chunk('半段回复');
      return;
    }
    if (text.includes('[thought]')) {
      chunk('只有思考', 'agent_thought_chunk');
    } else if (text.includes('[escaped]')) {
      chunk('第一行\n"引号"');
      chunk('\\第二行🚢');
    } else if (!text.includes('[empty]')) {
      chunk('回复-' + sessionId + '-' + turn);
    }
    if (text.includes('[late-error]')) return fail('fixture: failed after text');
    if (text.includes('[no-stop]')) return ok({});
    const stopReason = text.includes('[length]') ? 'max_tokens'
      : text.includes('[cancel]') ? 'cancelled'
      : text.includes('[refuse]') ? 'refusal' : 'end_turn';
    if (text.includes('[no-usage]')) return ok({ stopReason });
    if (text.includes('[blank-usage]')) return ok({ stopReason, usage: {} });
    if (text.includes('[partial-usage]')) return ok({ stopReason, usage: { outputTokens: 4 } });
    if (text.includes('[zero-usage]')) return ok({ stopReason, usage: {
      inputTokens: 1, cachedReadTokens: 0, outputTokens: 0, totalTokens: 1,
    } });
    const usage = { inputTokens: 13, outputTokens: 9, cachedReadTokens: 4, totalTokens: 26 };
    return ok({ stopReason, usage });
  }
  if (method === 'session/cancel') {
    record(method);
    if (pendingId != null) send({ id: pendingId, result: { stopReason: 'cancelled' } });
    pendingId = null;
    return;
  }
  if (id != null) fail('fixture: unsupported method ' + method);
});
