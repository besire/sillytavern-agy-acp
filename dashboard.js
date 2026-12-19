// 本地同源移动/桌面可视化控制台（http://127.0.0.1:8770/）：
// 专为安卓手机本地桥接（Tavo / OMate / ChatterUI / Termux）与 Docker 独立模式设计，支持浏览器「添加到主屏幕」作为本地 App 使用。
// 安全边界：严禁下发任何跨域 Access-Control-Allow-Origin 头，且所有 /dashboard/api/* 接口强制校验 X-AGY-Dashboard 自定义头与同源 Origin，彻底免疫恶意网页跨域探测与 CSRF。

const LOCAL_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

function sendJson(res, statusCode, data) {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendHtml(res, html) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    'Content-Length': Buffer.byteLength(html),
  });
  res.end(html);
}

function isSameLocalOrigin(req) {
  if (req.headers['x-agy-dashboard'] !== '1') {
    return false;
  }
  const origin = req.headers.origin;
  if (origin && !LOCAL_ORIGIN_RE.test(String(origin))) {
    return false;
  }
  const secFetchSite = req.headers['sec-fetch-site'];
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }
  return true;
}

function buildManifestJson(port) {
  return JSON.stringify({
    name: 'AGY ACP 本地桥接控制台',
    short_name: 'AGY 桥接',
    description: `Google Antigravity ACP 本地回环桥接控制台 (127.0.0.1:${port})`,
    start_url: '/',
    display: 'standalone',
    background_color: '#0f131a',
    theme_color: '#0f131a',
    icons: [
      {
        src:
          'data:image/svg+xml;utf8,' +
          encodeURIComponent(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="28" fill="#131924"/><circle cx="64" cy="64" r="38" fill="none" stroke="#4da3ff" stroke-width="10"/><circle cx="64" cy="64" r="14" fill="#37d67a"/></svg>',
          ),
        sizes: '128x128',
        type: 'image/svg+xml',
      },
    ],
  });
}

function buildDashboardHtml(version, host, port) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#0f131a" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <title>AGY ACP 本地桥接控制台 v${version}</title>
  <style>
    :root {
      --bg: #0f131a;
      --card: #171d28;
      --card-border: #263042;
      --text: #e8eef7;
      --muted: #93a1b7;
      --accent: #4da3ff;
      --ok: #37d67a;
      --warn: #f5a623;
      --danger: #ff5d5d;
      --chip: #202938;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 14px 12px 36px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 14px;
      line-height: 1.5;
    }
    .wrap { max-width: 680px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
    .card {
      background: var(--card);
      border: 1px solid var(--card-border);
      border-radius: 14px;
      padding: 14px;
    }
    .header-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .title { font-size: 17px; font-weight: 700; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: rgba(55, 214, 122, 0.16);
      color: var(--ok);
    }
    .badge.tier { background: rgba(77, 163, 255, 0.16); color: var(--accent); }
    .muted { color: var(--muted); font-size: 12px; }
    .section-title { font-size: 14px; font-weight: 700; margin: 0 0 10px; display: flex; justify-content: space-between; align-items: center; }
    .copy-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      background: var(--chip);
      border: 1px solid var(--card-border);
      border-radius: 10px;
      padding: 9px 11px;
      margin-bottom: 8px;
    }
    .copy-row code { font-size: 13px; color: #9fd0ff; word-break: break-all; }
    .btn {
      appearance: none;
      border: 1px solid var(--card-border);
      background: #232e40;
      color: var(--text);
      border-radius: 9px;
      padding: 8px 12px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      min-height: 36px;
      white-space: nowrap;
    }
    .btn:active { transform: scale(0.98); }
    .btn.primary { background: #2160b8; border-color: #357ae8; color: #fff; }
    .btn.danger { background: rgba(255, 93, 93, 0.15); border-color: rgba(255, 93, 93, 0.4); color: #ff8080; }
    .stats-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .stat-box { background: var(--chip); border-radius: 10px; padding: 10px; }
    .stat-label { color: var(--muted); font-size: 12px; }
    .stat-val { font-size: 18px; font-weight: 700; margin-top: 2px; overflow-wrap: anywhere; }
    .turn-info { margin-top: 8px; line-height: 1.6; overflow-wrap: anywhere; }
    .turn-info summary { cursor: pointer; }
    #val-layout { white-space: pre-line; max-height: 12em; overflow: auto; }
    .quota-group { margin-bottom: 10px; padding-bottom: 10px; border-bottom: 1px solid var(--card-border); }
    .quota-group:last-child { margin-bottom: 0; padding-bottom: 0; border-bottom: none; }
    .bucket-row { margin-top: 7px; }
    .bucket-head { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 4px; }
    .bar-bg { height: 8px; background: #0d1118; border-radius: 999px; overflow: hidden; }
    .bar-fill { height: 100%; background: var(--ok); border-radius: 999px; transition: width 0.25s; }
    .bar-fill.mid { background: var(--warn); }
    .bar-fill.low { background: var(--danger); }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .chip {
      background: var(--chip);
      border: 1px solid var(--card-border);
      color: var(--text);
      border-radius: 8px;
      padding: 6px 10px;
      font-size: 12px;
      cursor: pointer;
      user-select: none;
    }
    .chip:active { background: #2d3c56; }
    .field { margin-bottom: 10px; }
    .field label { display: flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer; }
    .field input[type="text"], .field input[type="number"] {
      width: 100%;
      margin-top: 5px;
      padding: 9px 10px;
      border-radius: 9px;
      border: 1px solid var(--card-border);
      background: #0e131b;
      color: var(--text);
      font-size: 14px;
    }
    .session-item {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      background: var(--chip);
      border-radius: 9px;
      margin-bottom: 6px;
      font-size: 12px;
    }
    .warn-banner {
      background: rgba(245, 166, 35, 0.14);
      border: 1px solid rgba(245, 166, 35, 0.4);
      color: #ffd085;
      padding: 10px 12px;
      border-radius: 10px;
      font-size: 12px;
      margin-bottom: 8px;
    }
    .toast {
      position: fixed;
      left: 50%;
      bottom: 20px;
      transform: translateX(-50%);
      background: #2160b8;
      color: #fff;
      padding: 8px 16px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 600;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.2s;
      z-index: 99;
    }
    .toast.show { opacity: 1; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="header-row">
        <div class="title">
          <span>AGY ACP 本地桥接</span>
          <span class="badge" id="st-badge">在线 v${version}</span>
          <span class="badge tier" id="tier-badge" style="display:none;"></span>
        </div>
        <button class="btn" id="btn-refresh">刷新</button>
      </div>
      <div class="muted" style="margin-top:6px;">
        仅限本机回环访问（127.0.0.1:${port}）· 手机浏览器菜单可点「添加到主屏幕」像 App 一样打开
      </div>
    </div>

    <div id="warn-wrap"></div>

    <div class="card">
      <div class="section-title">
        <span>一键接入配置（SillyTavern / Tavo / OMate / ChatterUI）</span>
      </div>
      <div class="copy-row">
        <div>
          <div class="muted">OpenAI 兼容接口地址 (API Base URL)</div>
          <code id="api-url">http://${host}:${port}/v1</code>
        </div>
        <button class="btn primary" data-copy="http://${host}:${port}/v1">复制地址</button>
      </div>
      <div class="copy-row" style="margin-bottom:0;">
        <div>
          <div class="muted">API 密钥（随便填任意非空字符即可）</div>
          <code>agy-local</code>
        </div>
        <button class="btn" data-copy="agy-local">复制密钥</button>
      </div>
    </div>

    <div class="card">
      <div class="section-title">
        <span>缓存命中率与会话状态</span>
        <button class="btn danger" id="btn-reset-all">重置全部会话</button>
      </div>
      <div class="muted" style="margin-bottom:10px;">仅传文本，忽略图片，只返回一个候选。temperature、top_p、max_tokens、stop 等参数不会传给 ACP。</div>
      <div class="stats-grid">
        <div class="stat-box">
          <div class="stat-label">最近一轮缓存命中率</div>
          <div class="stat-val" id="val-cache">--</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">活跃会话进程</div>
          <div class="stat-val" id="val-sessions">0</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">请求 / 完成 / 有用量</div>
          <div class="stat-val" id="val-counts">0 / 0 / 0</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">复用 / 重建</div>
          <div class="stat-val" id="val-reuse">0 / 0</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">累计缓存读取 Token</div>
          <div class="stat-val" id="val-cached-tok">0</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">累计新输入 / 输出</div>
          <div class="stat-val" id="val-io-tok" style="font-size:14px;">0 / 0</div>
        </div>
      </div>
      <div id="val-turn" class="muted turn-info"></div>
      <details class="muted turn-info">
        <summary>查看最近会话建立时的消息顺序</summary>
        <div id="val-layout"></div>
        <div>数字对应原消息位置。系统指令会排在历史对话之前，当前输入单独发送。</div>
      </details>
      <div id="sessions-list" style="margin-top:10px;"></div>
    </div>

    <div class="card">
      <div class="section-title">
        <span>官方剩余额度（零 Token 消耗）</span>
        <button class="btn" id="btn-quota">查询额度</button>
      </div>
      <div id="quota-box" class="muted">正在读取额度...</div>
    </div>

    <div class="card">
      <div class="section-title">
        <span>点选复制模型名（免手机手打）</span>
        <button class="btn" id="btn-models">刷新模型</button>
      </div>
      <div id="models-meta" class="muted" style="margin-bottom:8px;">正在读取模型列表...</div>
      <div id="models-chips" class="chips"></div>
    </div>

    <div class="card">
      <div class="section-title"><span>运行期设置（立即生效并自动保存）</span></div>
      <div class="field">
        <label><input type="checkbox" id="cfg-rewind" checked /> 有聊天标识时，删楼或回退自动重建会话</label>
      </div>
      <div class="field">
        <label><input type="checkbox" id="cfg-reroll-cache" /> 消息和系统设定完全相同时，重抽保留会话</label>
      </div>
      <div class="field">
        <label><input type="checkbox" id="cfg-wb-delta" checked /> 续聊时同步世界书、表格与其他系统设定</label>
      </div>
      <div class="field">
        <label><input type="checkbox" id="cfg-wb-strict" checked /> 严格同步设定（默认）。替换、移除或重排时重建，连续超长更新分批发送。取消勾选使用旧版去重，可能遗漏撤回或恢复。</label>
      </div>
      <div class="field">
        <label><input type="checkbox" id="cfg-thoughts" /> 输出思维链 &lt;think&gt; 标签</label>
      </div>
      <div class="field">
        <label><input type="checkbox" id="cfg-inline-err" checked /> 在错误提示中附加中文排查建议</label>
      </div>
      <div class="field">
        <div class="muted">单轮超时时间（秒，30 ~ 900）</div>
        <input type="number" id="cfg-timeout" min="30" max="900" value="300" />
      </div>
      <div class="field">
        <div class="muted">可选：AGY 子进程代理地址（未开全局 VPN/TUN 时填，如 127.0.0.1:7890 或 socks5://127.0.0.1:10808）</div>
        <input type="text" id="cfg-proxy" placeholder="留空则直连 / 跟随系统 TUN" />
      </div>
      <button class="btn primary" id="btn-save-cfg" style="width:100%;">保存并应用设置</button>
    </div>
  </div>

  <div class="toast" id="toast">已复制</div>

  <script>
    const HEADERS = { 'X-AGY-Dashboard': '1', 'Content-Type': 'application/json' };
    const toastEl = document.getElementById('toast');
    let toastTimer = null;

    function showToast(msg) {
      toastEl.textContent = msg;
      toastEl.classList.add('show');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => toastEl.classList.remove('show'), 1800);
    }

    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        showToast('已复制：' + text);
      } catch {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        showToast('已复制：' + text);
      }
    }

    document.querySelectorAll('[data-copy]').forEach((btn) => {
      btn.addEventListener('click', () => copyText(btn.getAttribute('data-copy')));
    });

    function fmtCountdown(iso) {
      if (!iso) return '';
      const diff = new Date(iso).getTime() - Date.now();
      if (!Number.isFinite(diff) || diff <= 0) return '即将重置';
      const mins = Math.floor(diff / 60000);
      const d = Math.floor(mins / 1440);
      const h = Math.floor((mins % 1440) / 60);
      const m = mins % 60;
      if (d > 0) return d + '天' + h + '小时后重置';
      if (h > 0) return h + '小时' + m + '分后重置';
      return m + '分钟后重置';
    }

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    let formLoadedOnce = false;

    async function loadStatus() {
      try {
        const res = await fetch('/dashboard/api/status', { headers: HEADERS });
        const data = await res.json();
        const pool = data.pool || {};
        const cfg = data.config || {};
        const tierName = data.tier?.name || pool.tier?.name || '';
        const tierEl = document.getElementById('tier-badge');
        if (tierName) {
          tierEl.textContent = tierName;
          tierEl.style.display = 'inline-flex';
        }

        const last = pool.lastTurnMetrics;
        const prior = pool.lastUsageMetrics;
        const tot = pool.totals || {};
        const cumulative = key => (tot.reportedFields?.[key] ?? (!tot.reportedFields && tot.usageTurns))
          ? Number(tot[key]).toLocaleString() : '未提供';
        document.getElementById('val-cache').textContent = !last ? '等待首轮'
          : last.cacheHitPercent == null ? '未提供' : last.cacheHitPercent + '%';
        document.getElementById('val-sessions').textContent = String(pool.activeSessions ?? 0);
        document.getElementById('val-counts').textContent = [tot.requests, tot.turns, tot.usageTurns].map(n => n ?? 0).join(' / ');
        document.getElementById('val-reuse').textContent = [tot.reusedTurns || 0, tot.rebuiltTurns || 0].join(' / ');
        document.getElementById('val-cached-tok').textContent = cumulative('cachedReadTokens');
        document.getElementById('val-io-tok').textContent = cumulative('inputTokens') + ' / ' + cumulative('outputTokens');
        document.getElementById('val-turn').textContent = !last ? '' :
          (!last.hasUsage && prior ? '最近有用量的是第 ' + prior.turn + ' 轮。' : '') +
          '第 ' + last.turn + ' 轮建会话发送 ' + last.systemCharsSent + ' 字符，提问 ' + last.promptCharsSent +
          ' 字符，内含设定增量 ' + last.deltaChars + ' 字符，待补 ' + last.deferredChars + ' 字符。';
        const layout = last?.layout;
        document.getElementById('val-layout').textContent = layout ? [
          '原始顺序  ' + layout.input.join(' → '),
          '建会话  ' + (layout.system.join(' → ') || '无'),
          '首次提问  ' + (layout.prompt.join(' → ') || '无'),
        ].join('\\n') : '等待首次生成';

        const warns = pool.warnings || [];
        const errs = pool.recentErrors || [];
        document.getElementById('warn-wrap').innerHTML =
          warns.map((w) => '<div class="warn-banner">' + esc(w.message) + '</div>').join('') +
          errs
            .slice(0, 3)
            .map(
              (e) =>
                '<div class="warn-banner" style="border-color:rgba(255,93,93,0.45);color:#ffb3b3;background:rgba(255,93,93,0.12)">' +
                '<strong>最近底层报错 (' + esc(e.model) + ')：</strong>' + esc(e.error) + '</div>',
            )
            .join('');

        const sessions = pool.sessions || [];
        const sBox = document.getElementById('sessions-list');
        if (sessions.length === 0) {
          sBox.innerHTML = '<div class="muted">当前无驻留子进程（发消息时自动按需拉起）</div>';
        } else {
          sBox.innerHTML = sessions
            .map(
              (s) =>
                '<div class="session-item">' +
                '<div><strong>' + esc(s.model || s.modelFamily || 'default') + '</strong> · 轮次 ' + esc(s.turnCount) +
                (s.deferredChars > 0 ? ' · 设定待补 ' + esc(s.deferredChars) + ' 字符' : '') +
                (s.busy ? ' · <span style="color:#4da3ff">生成中</span>' : '') +
                '<div class="muted">会话 ' + esc(String(s.chatKey).slice(0, 10)) + '</div></div>' +
                '<button class="btn danger" data-kill="' + esc(s.laneKey || s.chatKey) + '">关闭</button></div>',
            )
            .join('');
          sBox.querySelectorAll('[data-kill]').forEach((b) => {
            b.addEventListener('click', async () => {
              await fetch('/dashboard/api/reset', {
                method: 'POST',
                headers: HEADERS,
                body: JSON.stringify({ chatKey: b.getAttribute('data-kill') }),
              });
              showToast('已关闭该会话');
              loadStatus();
            });
          });
        }

        const models = data.models || [];
        renderModels(models, data.modelsSource, data.modelsFetchedAt);

        if (!formLoadedOnce) {
          formLoadedOnce = true;
          document.getElementById('cfg-rewind').checked = cfg.autoRebuildOnRewind !== false;
          document.getElementById('cfg-reroll-cache').checked = Boolean(cfg.keepCacheOnReroll);
          const sync = document.getElementById('cfg-wb-delta');
          const strict = document.getElementById('cfg-wb-strict');
          sync.checked = cfg.injectWorldbookDelta !== false;
          strict.checked = cfg.worldbookMode === 'strict';
          strict.disabled = !sync.checked;
          sync.onchange = () => { strict.disabled = !sync.checked; };
          document.getElementById('cfg-thoughts').checked = Boolean(cfg.includeThoughts);
          document.getElementById('cfg-inline-err').checked = cfg.inlineErrors !== false;
          document.getElementById('cfg-timeout').value = String(cfg.turnTimeoutSeconds || 300);
          document.getElementById('cfg-proxy').value = cfg.proxyUrl || '';
        }
      } catch (e) {
        document.getElementById('st-badge').textContent = '连接断开';
      }
    }

    async function loadQuota(force = false) {
      const box = document.getElementById('quota-box');
      if (force) box.textContent = '正在实时查询官方额度...';
      try {
        const res = await fetch('/dashboard/api/quota' + (force ? '?force=1' : ''), { headers: HEADERS });
        const q = await res.json();
        if (!q.ok) {
          box.innerHTML = '<span style="color:#ff8080">查询失败：' + esc(q.error || '未知错误') + '（请确认已执行 agy acp --login 且网络畅通）</span>';
          return;
        }
        const groups = q.groups || [];
        if (groups.length === 0) {
          box.textContent = '暂无分组额度数据';
          return;
        }
        box.innerHTML = groups
          .map((g) => {
            const bucketsHtml = (g.buckets || [])
              .map((b) => {
                const pct = Number.isFinite(b.remainingPercent) ? Math.max(0, Math.min(100, b.remainingPercent)) : null;
                const cls = pct <= 15 ? 'low' : pct <= 40 ? 'mid' : '';
                const label = b.name || b.window || '配额';
                const cd = fmtCountdown(b.resetTime);
                return (
                  '<div class="bucket-row">' +
                  '<div class="bucket-head"><span>' + esc(label) + (cd ? ' · <span class="muted">' + esc(cd) + '</span>' : '') +
                  '</span><strong>' + (pct == null ? '未提供' : pct + '%') + '</strong></div>' +
                  (pct == null ? '' : '<div class="bar-bg"><div class="bar-fill ' + cls + '" style="width:' + pct + '%"></div></div>') +
                  '</div>'
                );
              })
              .join('');
            return '<div class="quota-group"><div><strong>' + esc(g.name) + '</strong></div>' + (bucketsHtml || '<div class="muted">官方未提供剩余百分比</div>') + '</div>';
          })
          .join('');
      } catch (e) {
        box.textContent = '额度请求失败：' + e.message;
      }
    }

    function renderModels(models, source, fetchedAt) {
      const chipsBox = document.getElementById('models-chips');
      const metaEl = document.getElementById('models-meta');
      const list = Array.isArray(models) ? models : [];
      if (metaEl) {
        const srcTxt =
          source === 'cli'
            ? '官方 CLI 实时拉取'
            : source === 'acp_session'
              ? 'ACP 会话实时同步'
              : '内置兜底列表（点右上刷新获取最新模型）';
        const timeTxt = fetchedAt ? ' · ' + new Date(fetchedAt).toLocaleTimeString() : '';
        metaEl.textContent = '共 ' + list.length + ' 个模型 · ' + srcTxt + timeTxt;
      }
      chipsBox.innerHTML = list.map((m) => '<span class="chip" data-m="' + esc(m) + '">' + esc(m) + '</span>').join('');
      chipsBox.querySelectorAll('[data-m]').forEach((el) => {
        el.addEventListener('click', () => copyText(el.getAttribute('data-m')));
      });
    }

    async function refreshModels(force = true) {
      const btn = document.getElementById('btn-models');
      const metaEl = document.getElementById('models-meta');
      if (btn) btn.disabled = true;
      if (metaEl) metaEl.textContent = '正在实时拉取官方最新模型列表（含新发布模型）...';
      try {
        const res = await fetch('/dashboard/api/models' + (force ? '?force=1' : ''), { headers: HEADERS });
        const data = await res.json();
        renderModels(data.models || [], data.source, data.fetchedAt);
        if (data.cooldown) {
          showToast('刚刚已刷新过，共 ' + (data.models?.length || 0) + ' 个模型');
        } else if (data.ok) {
          showToast('已拉取最新模型（共 ' + (data.models?.length || 0) + ' 个）');
        } else {
          showToast('拉取失败：' + (data.error || '请检查登录与代理'));
        }
      } catch (e) {
        showToast('刷新模型失败：' + e.message);
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    document.getElementById('btn-refresh').addEventListener('click', () => {
      loadStatus();
      loadQuota(false);
    });
    document.getElementById('btn-models').addEventListener('click', () => refreshModels(true));
    document.getElementById('btn-quota').addEventListener('click', () => loadQuota(true));
    document.getElementById('btn-reset-all').addEventListener('click', async () => {
      await fetch('/dashboard/api/reset', { method: 'POST', headers: HEADERS, body: '{}' });
      showToast('已重置全部活跃会话');
      loadStatus();
    });
    document.getElementById('btn-save-cfg').addEventListener('click', async () => {
      const payload = {
        autoRebuildOnRewind: document.getElementById('cfg-rewind').checked,
        keepCacheOnReroll: document.getElementById('cfg-reroll-cache').checked,
        injectWorldbookDelta: document.getElementById('cfg-wb-delta').checked,
        worldbookMode: document.getElementById('cfg-wb-strict').checked ? 'strict' : 'legacy',
        includeThoughts: document.getElementById('cfg-thoughts').checked,
        inlineErrors: document.getElementById('cfg-inline-err').checked,
        turnTimeoutSeconds: Number(document.getElementById('cfg-timeout').value || 300),
        proxyUrl: document.getElementById('cfg-proxy').value.trim(),
      };
      const res = await fetch('/dashboard/api/config', {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        showToast('设置已保存并生效');
        formLoadedOnce = false;
        loadStatus();
      } else {
        showToast('保存失败');
      }
    });

    loadStatus();
    loadQuota(false);
    setInterval(loadStatus, 10000);
  </script>
</body>
</html>`;
}

/**
 * 创建同源本地可视化控制台请求处理器。
 * @param {object} opts
 * @param {string} opts.version
 * @param {string} opts.host
 * @param {number} opts.port
 * @param {import('./sessions.js').SessionPool} opts.sessionPool
 * @param {() => string[]} opts.getModels
 * @param {() => object} opts.getConfig
 * @param {(patch: object) => object} opts.updateConfig
 * @param {(opts?: { force?: boolean }) => Promise<object>} opts.getQuota
 * @param {(req: import('node:http').IncomingMessage) => Promise<any>} opts.readJsonBody
 */
export function createDashboardHandler({
  version,
  host,
  port,
  sessionPool,
  getModels,
  getModelsSnapshot,
  refreshModels,
  getConfig,
  updateConfig,
  getQuota,
  readJsonBody,
}) {
  const html = buildDashboardHtml(version, host, port);
  const manifest = buildManifestJson(port);

  return async function handleDashboardRoute(req, res, method, pathname) {
    if (method === 'GET' && (pathname === '/' || pathname === '/dashboard')) {
      sendHtml(res, html);
      return true;
    }

    if (method === 'GET' && pathname === '/manifest.webmanifest') {
      res.writeHead(200, {
        'Content-Type': 'application/manifest+json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(manifest),
      });
      res.end(manifest);
      return true;
    }

    if (!pathname.startsWith('/dashboard/api/')) {
      return false;
    }

    if (!isSameLocalOrigin(req)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: cross-origin access denied' });
      return true;
    }

    if (method === 'GET' && pathname === '/dashboard/api/status') {
      const poolStats = sessionPool.getStats();
      const modelSnap =
        typeof getModelsSnapshot === 'function'
          ? getModelsSnapshot()
          : { models: Array.isArray(getModels?.()) ? getModels() : [], source: 'cli', fetchedAt: null };
      if (typeof refreshModels === 'function') {
        refreshModels({ maxAgeMs: 5 * 60 * 1000, background: true }).catch(() => {});
      }
      sendJson(res, 200, {
        ok: true,
        version,
        host,
        port,
        tier: poolStats.tier || null,
        models: modelSnap.models,
        modelsSource: modelSnap.source,
        modelsFetchedAt: modelSnap.fetchedAt,
        config: getConfig(),
        pool: poolStats,
      });
      return true;
    }

    if (method === 'GET' && pathname === '/dashboard/api/models') {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const force = urlObj.searchParams.get('force') === '1' || urlObj.searchParams.get('force') === 'true';
      if (typeof refreshModels === 'function') {
        const snap = await refreshModels({ force });
        sendJson(res, 200, snap);
      } else {
        const raw = await getModels({ force });
        const list = Array.isArray(raw) ? raw : raw?.models || [];
        sendJson(res, 200, { ok: true, models: list, source: 'cli', fetchedAt: new Date().toISOString() });
      }
      return true;
    }

    if (method === 'GET' && pathname === '/dashboard/api/quota') {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const force = urlObj.searchParams.get('force') === '1';
      const quota = await getQuota({ force });
      sendJson(res, 200, quota);
      return true;
    }

    if (method === 'POST' && pathname === '/dashboard/api/reset') {
      const body = await readJsonBody(req);
      const chatKey = typeof body?.chatKey === 'string' ? body.chatKey.trim() : '';
      const result = await sessionPool.resetSessions(chatKey);
      if (!chatKey) {
        sessionPool.clearWarnings();
      }
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }

    if (method === 'POST' && pathname === '/dashboard/api/config') {
      const body = await readJsonBody(req);
      const updated = updateConfig(body || {});
      sendJson(res, 200, { ok: true, config: updated });
      return true;
    }

    return false;
  };
}
