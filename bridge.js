// 本机 OpenAI 兼容桥。普通文字实时转发，输出工具只在整轮完成并通过验证后返回。
import crypto from 'node:crypto';
import http from 'node:http';
import { createDashboardHandler } from './dashboard.js';

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const PREFERRED_WRAPPER_NAMES = new Set([
  'submit_story_output',
  'izumi_content',
  'submit_response',
  'output_response',
  'write_response',
  'send_reply',
  'deliver_reply',
]);
const PREFERRED_ARG_KEYS = ['response', 'content', 'text', 'output', 'reply', 'story', 'message'];

// SillyTavern 1.19.1 forwards only the HTTP reason phrase on non-streaming
// upstream errors. Use fixed ASCII text here, never model or CLI output.
const ERROR_TITLES = new Map([
  ['model_selection_failed', 'AGY model selection failed'],
  ['unsupported_output_tool', 'AGY unsupported output tool'],
  ['invalid_tool_output', 'AGY invalid or incomplete tool output'],
  ['prompt_timeout', 'AGY generation timed out'],
  ['prompt_cancelled', 'AGY generation cancelled'],
  ['incomplete_reply', 'AGY generation incomplete'],
  ['empty_reply', 'AGY returned no assistant text'],
  ['ACP_RPC_ERROR', 'AGY generation failed'],
]);

function sendJson(res, statusCode, payload) {
  if (res.headersSent || res.writableEnded) return;
  const title = ERROR_TITLES.get(payload.error?.code);
  if (title) res.statusMessage = title;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendOpenAiError(res, statusCode, message, type = 'invalid_request_error') {
  sendJson(res, statusCode, {
    error: {
      message,
      type,
      param: null,
      code: null,
    },
  });
}

function writeSseFrame(res, dataObj) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`data: ${JSON.stringify(dataObj)}\n\n`);
  } catch {
    // 客户端中途断连时忽略 socket 写入异常
  }
}

function finishSse(res) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write('data: [DONE]\n\n');
    res.end();
  } catch {
    // ignore
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;

    req.on('data', (chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        failed = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (failed) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON in request body'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => {
      if (failed) return;
      failed = true;
      reject(err);
    });
  });
}

function normalizePathname(rawUrl = '/') {
  try {
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const collapsed = parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
    return collapsed || '/';
  } catch {
    return '/';
  }
}

function isModelsRoute(pathname) {
  return pathname === '/models' || pathname.endsWith('/models');
}

function isChatCompletionsRoute(pathname) {
  return pathname === '/chat/completions' || pathname.endsWith('/chat/completions');
}

const SCHEMA_ANNOTATIONS = ['title', 'description', 'default', 'examples', '$comment', '$schema'];
const OBJECT_FIELDS = new Set([...SCHEMA_ANNOTATIONS, 'type', 'properties', 'required', 'additionalProperties']);
const STRING_FIELDS = new Set([...SCHEMA_ANNOTATIONS, 'type', 'minLength', 'maxLength', 'enum', 'const']);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function invalidTool(message) {
  return Object.assign(new Error(message), { code: 'unsupported_output_tool', statusCode: 400 });
}

function matchesStringSchema(schema, text) {
  if (schema.const !== undefined && text !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(text)) return false;
  if (schema.minLength === undefined && schema.maxLength === undefined) return true;
  const length = Array.from(text).length; // JSON Schema counts Unicode code points.
  return length >= (schema.minLength ?? 0) && length <= (schema.maxLength ?? Infinity);
}

// Only accept constraints we can check for the actual one-property object we send.
function parseWrapper(tool) {
  const { name, parameters } = tool.function;
  const props = parameters?.properties;
  const required = parameters?.required === undefined ? [] : parameters.required;
  const extra = parameters?.additionalProperties;
  if (tool.type !== 'function' || !isObject(parameters) || !isObject(props) ||
      (parameters.type !== undefined && parameters.type !== 'object') ||
      Object.keys(parameters).some(k => !OBJECT_FIELDS.has(k)) ||
      (extra !== undefined && typeof extra !== 'boolean' && !isObject(extra)) ||
      !Array.isArray(required) || required.length > 1) {
    throw invalidTool(`输出工具 ${name} 仅支持一个字符串参数，无法满足该对象结构或必填字段。`);
  }
  const strings = Object.keys(props).filter(k => props[k]?.type === 'string');
  const argKey = required.length ? required[0] :
    (strings.length === 1 ? strings[0] : PREFERRED_ARG_KEYS.find(k => strings.includes(k)));
  if (!argKey || !strings.includes(argKey)) {
    throw invalidTool(`无法确定输出工具 ${name} 的字符串参数。`);
  }
  const schema = props[argKey];
  const { minLength = 0, maxLength = Infinity } = schema;
  if (Object.keys(schema).some(k => !STRING_FIELDS.has(k)) ||
      !Number.isSafeInteger(minLength) || minLength < 0 ||
      (schema.maxLength !== undefined && !Number.isSafeInteger(maxLength)) || maxLength < minLength ||
      (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.some(x => typeof x === 'string'))) ||
      (schema.const !== undefined && typeof schema.const !== 'string')) {
    throw invalidTool(`输出工具 ${name} 的字符串约束不受支持。`);
  }
  const values = schema.const !== undefined ? [schema.const] : schema.enum;
  if (maxLength === 0 || (values && !values.some(value =>
    typeof value === 'string' && value.trim() && matchesStringSchema(schema, value)))) {
    throw invalidTool(`输出工具 ${name} 的约束不允许任何非空正文。`);
  }
  return { toolName: name, argKey, schema };
}

/** Single-string output adapters only. Describing a normal tool never authorizes calling it. */
export function detectOutputToolWrapper(body, aliases = []) {
  const choice = body?.tool_choice ?? 'auto';
  if (choice === 'none') return null;
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  const allowed = new Set([...PREFERRED_WRAPPER_NAMES, ...aliases]);
  const candidates = tools.filter(t => allowed.has(t?.function?.name));
  if (isObject(choice)) {
    const name = choice.function?.name;
    const matches = candidates.filter(t => t.function.name === name);
    if (choice.type !== 'function' || matches.length !== 1) {
      throw invalidTool('指定的函数必须是请求中唯一匹配且已登记的输出工具。');
    }
    return parseWrapper(matches[0]);
  }
  if (choice === 'required') {
    if (candidates.length !== 1) throw invalidTool('必选工具模式需要唯一的已登记输出工具。');
  } else if (choice !== 'auto') {
    throw invalidTool('不支持该 tool_choice。');
  }
  if (!candidates.length) return null;
  const [selected] = candidates;
  if (candidates.some(t => t !== selected && t.function.name === selected.function.name)) {
    throw invalidTool('请求中有重名的输出工具。');
  }
  return parseWrapper(selected);
}

function validateOutput(wrapper, result) {
  if (result.finishReason !== 'stop' || result.stopReason !== 'end_turn' ||
      !matchesStringSchema(wrapper.schema, result.text)) {
    throw Object.assign(new Error('回复未完成或不符合输出工具的参数约束，未发送工具调用。'), {
      code: 'invalid_tool_output',
    });
  }
}

const SAFETY_KEYWORDS_RE =
  /prohibited_content|safety|harm_category|content[_\s-]?filter|blocklist|recitation|refusal|blocked\b|unsafe|policy\s*violation|finishreason:\s*other/i;

function sanitizeRawSnippet(raw) {
  const cleaned = String(raw || '')
    .replace(/[A-Za-z]:\\[^\s"'),]+/g, '<path>')
    .replace(/\/home\/[^\s"'),]+/g, '<path>')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 140 ? `${cleaned.slice(0, 140)}...` : cleaned;
}

/**
 * 将底层英文 RPC / CLI / 网络报错归纳翻译为直白易懂的酒馆中文排错提示。
 * @param {any} err
 * @returns {string}
 */
export function humanizeAgyError(err) {
  const errMsg = String(err?.message || err || '');
  const stderr = String(err?.stderrHint || '');
  const combined = `${errMsg}\n${stderr}`;
  const shortRaw = sanitizeRawSnippet(errMsg || stderr);
  const rawSuffix = shortRaw ? `\n（底层信息：${shortRaw}）` : '';

  if (SAFETY_KEYWORDS_RE.test(combined)) {
    return (
      '[AGY 提示：触发模型安全护甲（撞甲）]\n' +
      '本轮剧情或设定触发了上游模型的安全过滤机制，请求被直接拦截了。\n' +
      '建议：稍微收敛最新一楼里的直白敏感词、调整预设破甲表述，或换个模型档位重Roll试试。' +
      rawSuffix
    );
  }

  if (/tos_violation|terms of service|disabled in this account|account is paused|suspended|recertif/i.test(combined)) {
    return (
      '[AGY 提示：当前账号 AGY 权限受限（403）]\n' +
      '上游提示该账号的 Antigravity 服务被暂停或需要完成合规确认。请打开电脑/服务器终端单独运行一次 agy 查看官方给出的链接提示，切勿使用重要主力号。' +
      rawSuffix
    );
  }

  if (/429|resource_exhausted|quota|too many requests|rate[_\s-]?limit/i.test(combined)) {
    return (
      '[AGY 提示：触发速率限制或模型额度见底（429）]\n' +
      '常见原因有两种：\n' +
      '1. 若「空卡能出、挂大预设+角色卡报 429」：单次发送数万字设定触发了该账号（常见于免费白号）或高档位模型的单分钟输入 Token 峰值限流（TPM），或有后台插件在并发偷跑请求——建议切到 -low 档位模型、调小上下文长度并关闭函数调用/后台自动插件；\n' +
      '2. 该模型组的 5 小时或每周额度已用尽——可打开 http://127.0.0.1:8770/ 查看额度条，临时切另一模型组或等重置。' +
      rawSuffix
    );
  }

  if (/503|overloaded|capacity|service unavailable|internal error|bad gateway|502|500\b/i.test(combined)) {
    return (
      '[AGY 提示：上游模型服务器繁忙（503）]\n' +
      '当前选的模型正处于高峰期算力拥挤（高思考档或热门时段很常见）。等几秒钟直接重Roll，或者临时切到 -medium / -low 档位一般就能恢复。' +
      rawSuffix
    );
  }

  if (/401|unauthenticated|unauthorized|not logged in|login required|invalid_grant|token expired|auth/i.test(combined)) {
    return (
      '[AGY 提示：本机 AGY 未登录或登录已过期]\n' +
      '后台 agy 的登录授权失效了。请打开运行酒馆那台机器的终端执行 agy（或 agy acp --login），在浏览器重新登录账号后再回来发消息。' +
      rawSuffix
    );
  }

  if (/enoent|spawn .* agy|not recognized|cannot find the file/i.test(combined)) {
    return (
      '[AGY 提示：没找到本机 agy 程序]\n' +
      '插件没能在系统里找到 agy 可执行文件。请确认已用官方脚本安装好 agy CLI，然后重启一次酒馆。' +
      rawSuffix
    );
  }

  if (/model.*(not found|invalid|unknown|unsupported)|invalid model|unknown model/i.test(combined)) {
    return (
      '[AGY 提示：模型名称填错了]\n' +
      '当前填写的模型 ID 不存在（注意原版 AGY 模型名必须带档位后缀，例如 gemini-4-neon-medium，不能只写 gemini-4-neon）。请到插头面板重新拉取并选择模型。' +
      rawSuffix
    );
  }

  if (/context length|too many tokens|prompt is too long|exceeds maximum|maximum context/i.test(combined)) {
    return (
      '[AGY 提示：上下文长度超过模型上限]\n' +
      '当前累积的设定加聊天记录太长了。请点一下聊天框上方额度条右边的「扫帚图标」重置会话（或在酒馆减少上下文长度）后再继续。' +
      rawSuffix
    );
  }

  if (
    /econnrefused|econnreset|etimedout|enotfound|dial tcp|tls|handshake|proxy|socket hang up|network|timed out after/i.test(
      combined,
    )
  ) {
    return (
      '[AGY 提示：网络连接或代理超时]\n' +
      '本机 agy 连不上 Google 上游服务。请检查代理节点是否畅通；如果没开 TUN 模式，可打开酒馆右上角「扩展 → AGY ACP 额度与控制台」，在「AGY 子进程代理地址」填入本地代理端口（如 127.0.0.1:7890 或 127.0.0.1:10808）并点应用。' +
      rawSuffix
    );
  }

  return (
    '[AGY 提示：本轮调用出现异常]\n' +
    '与本机 agy 进程通信时出错了，建议点一下额度条右边的「扫帚图标」重置会话后再试一次。' +
    rawSuffix
  );
}

/**
 * 没有收到助手正文时，根据本轮实际返回的事件生成提示。
 * @param {any} result
 * @returns {string}
 */
export function buildEmptyReplyNotice(result) {
  if (result.aborted) return '';

  if (result.timedOut) {
    return (
      '[AGY 提示：等待模型出字超时]\n' +
      '已达到单轮等待时间上限仍未收到正文，可能是代理网络卡顿或高思考档位排队过久。建议检查代理网络，或切到 -medium / -low 档位重试。'
    );
  }

  if (result.permissionDeniedCount > 0) {
    return (
      `[AGY 提示：模型试图调用工具被安全拦截（共 ${result.permissionDeniedCount} 次）]\n` +
      '模型没有写正文，而是去调了工具并被插件拦下了。如果你在酒馆顶部第一个滑块面板里开了「函数调用（Function Calling）」或挂了非输出封装类的工具插件，请把它关掉再重Roll。'
    );
  }

  const reasonAndStderr = `${result.stopReason || ''}\n${result.stderrHint || ''}`;
  if (SAFETY_KEYWORDS_RE.test(reasonAndStderr)) {
    return (
      '[AGY 提示：触发模型安全护甲（撞甲）]\n' +
      '本轮输入或生成内容触发了上游模型的安全过滤机制，回复被拦截为空。\n' +
      '建议：稍微收敛最新一楼里的直白敏感描写、调整预设破甲词，或换个模型档位重Roll试试。'
    );
  }

  if (result.thoughtChars > 0) {
    return '本轮仅收到思考内容，没有收到助手正文。请检查上游返回信息后重试。';
  }

  return '本轮没有收到助手正文，未提交本轮记录。请检查上游返回信息后重试。';
}

function turnError(result, inlineErrors) {
  const code = result.failureCode;
  let message;
  if (code === 'prompt_timeout') {
    message = '本轮生成超时，回复未完成。请检查连接或调整单轮超时设置。';
  } else if (code === 'prompt_cancelled') {
    message = '本轮生成已取消，回复未完成。';
  } else if (code === 'empty_reply') {
    message = inlineErrors ? buildEmptyReplyNotice(result) : 'ACP returned no assistant text.';
  } else {
    message = `本轮生成未完成（${result.stopReason}）。`;
  }
  return Object.assign(new Error(message), { code, statusCode: result.timedOut ? 504 : 502 });
}

function describeFailure(err, inlineErrors) {
  if (err.code === 'model_selection_failed') {
    const reason = err.timedOut ? '选模超时' : '选模失败';
    return `${reason}，本轮未发送生成请求。${sanitizeRawSnippet(err.message)}`;
  }
  if (err.statusCode || err.code === 'invalid_tool_output') return err.message;
  return inlineErrors ? humanizeAgyError(err) : `AGY ACP error: ${sanitizeRawSnippet(err.message)}`;
}

/**
 * 创建仅绑定回环地址的 OpenAI 兼容 HTTP 桥服务器。
 * @param {object} options
 * @param {string} [options.host]
 * @param {number} [options.port]
 * @param {import('./sessions.js').SessionPool} options.sessionPool
 * @param {() => string[]} options.getModels
 * @param {() => { inlineErrors: boolean, heartbeatMs: number }} [options.getRuntimeOptions]
 * @param {(level: string, event: string, meta?: object) => void} [options.log]
 */
export function createBridgeServer({
  host = '127.0.0.1',
  port = 8770,
  sessionPool,
  getModels,
  getRuntimeOptions = () => ({ inlineErrors: true, heartbeatMs: 10_000 }),
  dashboardOptions = null,
  log = () => {},
}) {
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`Security violation: bridge server must bind strictly to 127.0.0.1 (got "${host}")`);
  }

  const handleDashboardRoute = dashboardOptions
    ? createDashboardHandler({
        version: dashboardOptions.version || '1.1.14-p1.1',
        host,
        port,
        sessionPool,
        getModels,
        getModelsSnapshot: dashboardOptions.getModelsSnapshot,
        refreshModels: dashboardOptions.refreshModels,
        getConfig: dashboardOptions.getConfig,
        updateConfig: dashboardOptions.updateConfig,
        getQuota: dashboardOptions.getQuota,
        readJsonBody,
      })
    : null;

  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const pathname = normalizePathname(req.url);

      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Allow': 'GET, POST, OPTIONS',
        });
        res.end();
        return;
      }

      if (handleDashboardRoute) {
        const handled = await handleDashboardRoute(req, res, method, pathname);
        if (handled) return;
      }

      if (method === 'GET' && (pathname === '/health' || pathname === '/v1/health')) {
        sendJson(res, 200, {
          ok: true,
          host,
          port,
          ...sessionPool.getStats(),
        });
        return;
      }

      if (method === 'GET' && isModelsRoute(pathname)) {
        const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
        const force =
          urlObj.searchParams.get('force') === '1' ||
          urlObj.searchParams.get('force') === 'true' ||
          urlObj.searchParams.get('refresh') === '1' ||
          urlObj.searchParams.get('refresh') === 'true';
        const rawModels = await getModels({ force });
        const models = Array.isArray(rawModels)
          ? rawModels
          : Array.isArray(rawModels?.models)
            ? rawModels.models
            : [];
        sendJson(res, 200, {
          object: 'list',
          data: models.map((id) => ({
            id,
            object: 'model',
            owned_by: 'antigravity',
          })),
        });
        return;
      }

      if (method === 'POST' && isChatCompletionsRoute(pathname)) {
        await handleChatCompletions(req, res, { sessionPool, getRuntimeOptions, log });
        return;
      }

      sendOpenAiError(res, 404, `Unknown route: ${method} ${pathname}`, 'not_found_error');
    } catch (err) {
      log('ERROR', 'bridge_unhandled_request_error', { error: err?.message || String(err) });
      sendOpenAiError(res, 500, `Internal bridge error: ${err?.message || 'unknown'}`, 'server_error');
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
  });

  return {
    server,
    async start() {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      log('INFO', 'bridge_listening', { host, port });
    },
    async close() {
      if (!server.listening) return;
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
      log('INFO', 'bridge_closed', { host, port });
    },
  };
}

const UNFORWARDED_PARAMETERS = [
  'temperature', 'top_p', 'top_k', 'max_tokens', 'max_completion_tokens', 'stop',
  'presence_penalty', 'frequency_penalty', 'seed', 'logit_bias',
];

function hasImage(message) {
  return Array.isArray(message?.content) &&
    message.content.some(part => ['image_url', 'image', 'input_image'].includes(part?.type));
}

// Record only parameter names, never prompt text, image URLs or values.
function describeInputLimits(body, pool) {
  const ignored = UNFORWARDED_PARAMETERS.filter(key => body[key] != null);
  if (ignored.length) pool.addWarning?.('parameters_ignored', `以下参数不会传给 ACP。\n${ignored.join('、')}`);
  if (Number(body.n) > 1) pool.addWarning?.('single_candidate', '请求了多个候选，当前桥只返回一个候选。');
  if (body.messages.some(hasImage)) {
    pool.addWarning?.('images_ignored', '当前桥只发送文本。请求中的图片已忽略，模型无法看到图片。');
    const lastUser = body.messages.findLast(message => message?.role === 'user');
    if (hasImage(lastUser) && !lastUser.content.some(part => {
      const text = typeof part === 'string' ? part : part?.type === 'text' ? part.text : '';
      return typeof text === 'string' && text.trim();
    })) return '当前桥无法读取图片。请在最新的用户消息中加入文字说明。';
  }
  return null;
}

async function handleChatCompletions(req, res, { sessionPool, getRuntimeOptions, log }) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendOpenAiError(res, err.statusCode || 400, err.message);
    return;
  }

  const messages = body?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    sendOpenAiError(res, 400, '"messages" must be a non-empty array');
    return;
  }

  const model = typeof body.model === 'string' && body.model.trim()
    ? body.model.trim()
    : 'gemini-4-neon-medium';
  const stream = Boolean(body.stream);
  const runtimeOptions = getRuntimeOptions();
  const inlineErrors = runtimeOptions?.inlineErrors !== false;
  const aliases = (process.env.AGY_ACP_OUTPUT_TOOLS || '').split(',').map(s => s.trim()).filter(Boolean);
  let wrapper;
  try {
    wrapper = detectOutputToolWrapper(body, aliases);
  } catch (err) {
    sendJson(res, 400, { error: { type: 'invalid_request_error', code: err.code, message: err.message } });
    return;
  }

  const inputError = describeInputLimits(body, sessionPool);
  if (inputError) {
    sendJson(res, 400, { error: { type: 'invalid_request_error', code: 'image_text_required', message: inputError } });
    return;
  }

  if (!wrapper && body.tool_choice !== 'none' && Array.isArray(body.tools) && body.tools.length) {
    log('WARN', 'bridge_non_wrapper_tools_ignored', { model, toolCount: body.tools.length });
    sessionPool.addWarning?.('background_tools_detected',
      '只支持已登记的单字符串输出工具。本次忽略了普通工具定义，回复将以文本返回。');
  }

  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });
  const disconnected = () => controller.signal.aborted || res.writableEnded || res.destroyed;
  const completion = {
    id: `chatcmpl-${crypto.randomBytes(12).toString('hex')}`,
    created: Math.floor(Date.now() / 1000),
    object: stream ? 'chat.completion.chunk' : 'chat.completion',
  };
  let heartbeat;
  let sentText = false;
  // SillyTavern creates an assistant message as soon as it receives a 200 stream.
  const openStream = () => {
    if (res.headersSent) return;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
  };
  const chunk = (delta, finish_reason = null) => {
    openStream();
    writeSseFrame(res, { ...completion, choices: [{ index: 0, delta, finish_reason }] });
  };
  if (stream) {
    heartbeat = setInterval(() => {
      if (disconnected()) return;
      // The paired ST extension sends a scope. Keep its local HTTP connection alive
      // without committing a 200 until text or a validated tool call is available.
      if (!res.headersSent && req.headers['x-agy-scope']) {
        res.writeProcessing();
        return;
      }
      openStream();
      res.write(': keep-alive\n\n');
    }, Math.max(5000, Number(runtimeOptions?.heartbeatMs || 10_000)));
  }

  try {
    const result = await sessionPool.runChatTurn({
      messages,
      model,
      scope: req.headers['x-agy-scope'],
      signal: controller.signal,
      onStart: start => { completion.model = start.model; },
      onChunk: stream && !wrapper ? text => {
        if (!text || disconnected()) return;
        if (!sentText) chunk({ role: 'assistant', content: '' });
        sentText = true;
        chunk({ content: text });
      } : undefined,
      validateReply: wrapper ? reply => validateOutput(wrapper, reply) : undefined,
    });
    if (disconnected()) return;
    if (result.failureCode) throw turnError(result, inlineErrors);
    completion.model = result.model;

    const message = { role: 'assistant', content: result.text };
    let finishReason = result.finishReason;
    if (wrapper) {
      message.content = null;
      message.tool_calls = [{
        ...(stream ? { index: 0 } : {}),
        id: `call_${crypto.randomBytes(10).toString('hex')}`,
        type: 'function',
        function: {
          name: wrapper.toolName,
          arguments: JSON.stringify({ [wrapper.argKey]: result.text }),
        },
      }];
      finishReason = 'tool_calls';
    }

    if (stream) {
      if (wrapper || !sentText) chunk(message);
      chunk({}, finishReason);
      return;
    }
    const input = result.usage?.inputTokens ?? null;
    const output = result.usage?.outputTokens ?? null;
    sendJson(res, 200, {
      ...completion,
      choices: [{ index: 0, message, finish_reason: finishReason }],
      usage: result.usage ? {
        prompt_tokens: input,
        completion_tokens: output,
        total_tokens: result.usage.totalTokens ?? null,
      } : null,
    });
  } catch (err) {
    if (disconnected()) return;
    log('ERROR', 'bridge_completion_failed', { model, code: err.code, error: err.message });
    let message = describeFailure(err, inlineErrors);
    if (sentText && !message.includes('未完成')) message = '本轮回复未完成。' + message;
    const type = err.statusCode === 400 ? 'invalid_request_error' : 'server_error';
    const error = { type, code: err.code || 'generation_failed', message };
    if (stream && res.headersSent) writeSseFrame(res, { error });
    else sendJson(res, err.statusCode || (err.timedOut ? 504 : 502), { error });
  } finally {
    clearInterval(heartbeat);
    if (stream && res.headersSent && !disconnected()) finishSse(res);
  }
}
