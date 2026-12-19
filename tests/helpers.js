import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridgeServer } from '../bridge.js';
import { SessionPool } from '../sessions.js';

export const model = 'fixture-low';
export const sys = content => ({ role: 'system', content });
export const a = content => ({ role: 'assistant', content });
export const u = content => ({ role: 'user', content });
export const greeting = a('欢迎来到码头。');
export const base = [greeting, u('第一步')];
export const tool = (name = 'submit_story_output') => ({
  type: 'function', function: { name, parameters: {
    type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false,
  } },
});

export async function post(url, body, headers = {}) {
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  });
  const raw = await response.text();
  const status = response.status;
  // SillyTavern's Custom router pipes the stream without copying its content type.
  if (!response.headers.get('content-type')?.includes('text/event-stream') && !/^(?:data:|:)/.test(raw)) {
    const json = JSON.parse(raw);
    const choice = json.choices?.[0];
    return { status, raw, json, error: json.error, model: json.model, finish: choice?.finish_reason,
      content: choice?.message?.content, calls: choice?.message?.tool_calls ?? [] };
  }
  const frames = raw.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim());
  assert.equal(frames.pop(), '[DONE]');
  const chunks = frames.map(line => JSON.parse(line));
  const deltas = chunks.map(c => c.choices?.[0]?.delta);
  return { status, raw, chunks, error: chunks.find(c => c.error)?.error, model: chunks[0]?.model,
    finish: chunks.at(-1)?.choices?.[0]?.finish_reason, content: deltas.map(d => d?.content ?? '').join(''),
    calls: deltas.flatMap(d => d?.tool_calls ?? []) };
}

// Only the sentinel executable is redirected. Keep real pipes, JSON-RPC, processes and HTTP sockets.
export function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-'));
  const trace = path.join(root, 'trace.ndjson');
  fs.writeFileSync(trace, '');
  const sentinel = path.join(root, 'fixture-only');
  const peer = fileURLToPath(new URL('./fixtures/peer.cjs', import.meta.url));
  const spawn = cp.spawn;
  let sequence = 0;
  cp.spawn = (file, args, opts) => {
    if (file !== sentinel) return spawn(file, args, opts);
    assert.equal(args[0], 'acp');
    return spawn(process.execPath, [peer], {
      ...opts, env: { SystemRoot: process.env.SystemRoot, TRACE: trace, SESSION_ID: 'S' + (++sequence) },
    });
  };
  syncBuiltinESMExports();
  const logs = [];
  const pool = new SessionPool({
    workspacesRoot: path.join(root, 'workspaces'), agyPath: sentinel, useSandbox: false,
    log: (level, event, meta) => logs.push({ level, event, meta }), ...options,
  });
  let bridge;
  let url;
  t.after(async () => {
    try {
      await bridge?.close();
      await pool.closeAll();
    } finally {
      cp.spawn = spawn;
      syncBuiltinESMExports();
      if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('agy-test-')) {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });

  const events = method => fs.readFileSync(trace, 'utf8').split('\n')
    .filter(Boolean).map(line => JSON.parse(line)).filter(e => e.event === method);
  return {
    root, pool, logs, events,
    starts: () => events('session/new'),
    prompts: () => events('session/prompt'),
    entry: () => [...pool.sessions.values()][0],
    turn: (messages = base, opts = {}) => pool.runChatTurn({ model, messages, ...opts }),
    async listen(runtime = {}) {
      bridge = createBridgeServer({
        port: 0, sessionPool: pool, getModels: () => [model],
        getRuntimeOptions: () => ({ ...runtime }),
      });
      await bridge.start();
      url = 'http://127.0.0.1:' + bridge.server.address().port + '/v1';
      return url;
    },
    request: (params = {}, headers = {}) =>
      post(url + '/chat/completions', { model, messages: base, ...params }, headers),
  };
}

export function assertFailure(result, code) {
  assert.ok(result.error?.message, result.raw);
  if (code) assert.equal(result.error.code, code);
  assert.equal(result.finish, undefined);
  assert.deepEqual(result.calls, []);
  assert.ok(!result.json?.choices);
  assert.ok(!result.chunks?.some(c => c.choices?.[0]?.finish_reason));
}
