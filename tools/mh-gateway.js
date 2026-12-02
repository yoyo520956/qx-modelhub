#!/usr/bin/env node
/* ModelHub 本地网关（纯本地 · 不依赖 QX · 不依赖云端）
 * 用法: node mh-gateway.js [端口]    默认 1234
 *  - /v1/models            模型清单（跟随上游，12 个 agnes）
 *  - /v1/chat/completions  对话（三 K 轮询；上游中断永不回报，换 K 一直轮）
 *  - /mh/                  面板（真实数据，可点「全部更新」跟上游同步）
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const { URL } = require('url');

const ROOT = '/var/minis/workspace/qx-modelhub';
const BUNDLE = path.join(ROOT, 'out', 'modelhub.js');
const STATE = '/var/minis/workspace/mh-gw-state.json';
const CODE = fs.readFileSync(BUNDLE, 'utf8');

const PORT = Number(process.argv[2] || 1234);
const KEYS = [
  'sk-21lAjV5PExy2f4DBKgkbL8pITcKTCtyWxGjiuLqaviJgJwhw',
  'sk-GvBHK8cXDDmBak9reQmzaW6AoK3EgjuI6UC9nJv2LsVuT3D8',
  'sk-XaGjXJS77FniRVmacdbsfUwf1OR4wtUxTSNtCFg4cV1HeS82'
];
const AGNES = 'https://api.agnes-ai.cn/v1';

/* ---------- 持久化 $prefs ---------- */
let store = {};
try { store = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) {}
function persist() { try { fs.writeFileSync(STATE, JSON.stringify(store)); } catch (e) {} }

global.$prefs = {
  valueForKey: k => (k in store ? store[k] : null),
  setValueForKey: (v, k) => { store[k] = v; persist(); return true; },
  removeValueForKey: k => { delete store[k]; persist(); return true; },
  removeAllValues: () => { store = {}; persist(); return true; }
};
global.$notify = (t, s, m) => log('[notify]', t, s, m || '');

/* ---------- 真实 $task.fetch（支持 https / 流式透传不需要，网关自己缓冲） ---------- */
let lastUpstream = null;   // 记录每次上游调用，用于展示轮询
global.$task = {
  fetch: req => new Promise((ok, bad) => {
    let u;
    try { u = new URL(req.url); } catch (e) { return bad({ error: 'bad url ' + req.url }); }
    const mod = u.protocol === 'https:' ? https : http;
    const body = req.body === undefined || req.body === null ? null : String(req.body);
    const headers = Object.assign({}, req.headers || {});
    const rq = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: req.method || 'GET', headers
    }, res => {
      const cs = [];
      res.on('data', c => cs.push(c));
      res.on('end', () => ok({
        statusCode: res.statusCode, headers: res.headers,
        body: Buffer.concat(cs).toString('utf8')
      }));
    });
    rq.on('error', e => bad({ error: e.message }));
    const auth = headers.Authorization || headers.authorization || '';
    lastUpstream = { key: String(auth).replace(/^Bearer\s+/i, ''), url: u.hostname + u.pathname };
    rq.setTimeout(60000, () => rq.destroy(new Error('upstream timeout')));
    if (body) rq.write(body);
    rq.end();
  })
};

/* ---------- 跑一次 bundle（等价 QX 执行一次脚本） ---------- */
function runBundle(reqObj) {
  return new Promise(resolve => {
    let done = false;
    global.$request = reqObj;
    global.$done = r => { if (!done) { done = true; resolve(r || {}); } };
    try {
      vm.runInThisContext(CODE, { filename: BUNDLE });
    } catch (e) {
      console.error('BUNDLE THROW', (e && e.stack) || e);
      resolve({ error: String(e && e.message || e) });
    }
  });
}

function log() {
  const t = new Date().toTimeString().slice(0, 8);
  console.log(t, ...arguments);
}

function replyOf(r) {
  // bundle 的 $done({status, headers, body})
  const o = r || {};
  const st = String(o.status || '');
  const m = /(\d{3})/.exec(st);
  const code = m ? Number(m[1]) : 200;
  return { code, headers: o.headers || {}, body: o.body === undefined ? '' : String(o.body) };
}

/* ---------- 面板/网关请求封装 ---------- */
async function mh(method, p, body, headers) {
  const u = 'http://127.0.0.1:' + PORT + p;
  const r = await runBundle({
    url: u, path: p, method: method || 'GET',
    headers: Object.assign({ Host: '127.0.0.1:' + PORT }, headers || {}),
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
  });
  return replyOf(r);
}

/* ---------- 播种：复用 Agnes 三账号 + 跟随上游 ---------- */
let PID = null;
async function agnesPid() {
  let st = {}; try { st = JSON.parse((await mh('GET', '/mh/api/state')).body); } catch (e) {}
  const l = (st.providers || []).filter(p => /agnes/i.test(p.base || ''));
  return l.length ? l[0].id : null;
}
async function syncUpstream(why) {
  try {
    const pid = PID || await agnesPid();
    if (!pid) return null;
    PID = pid;
    const r = await mh('POST', '/mh/api/provider.sync', { id: pid });
    let j = {}; try { j = JSON.parse(r.body); } catch (e) {}
    if (why) log('[' + why + '] 实时同步上游 → ' + ((j.discovered || []).length) + ' 个模型' + (j.err ? ' / ' + j.err : ''));
    return (j.discovered || []).length;
  } catch (e) { return null; }
}
async function seed() {
  let st = {}; try { st = JSON.parse((await mh('GET', '/mh/api/state')).body); } catch (e) {}
  let agnes = (st.providers || []).filter(p => /agnes/i.test(p.base || ''));
  if (!agnes.length) {
    const r = await mh('POST', '/mh/api/provider.add', { name: 'Agnes', base: AGNES, key: KEYS[0], type: 'openai' });
    let j = {}; try { j = JSON.parse(r.body); } catch (e) {}
    if (j.pid) { agnes = [{ id: j.pid }]; log('播种: 新建 Agnes 提供商', j.pid); }
  } else { log('播种: 复用 Agnes 提供商', agnes[0].id); }
  if (!agnes.length) { log('播种失败：没有 Agnes 提供商'); return null; }
  for (let i = 1; i < agnes.length; i++) { await mh('POST', '/mh/api/provider.del', { id: agnes[i].id }); log('播种: 删除重复提供商', agnes[i].id); }
  PID = agnes[0].id;
  await mh('POST', '/mh/api/provider.keys', { id: PID, keys: KEYS.join(',') });
  log('播种: 三账号已写入', PID);
  await syncUpstream('播种');
  st = {}; try { st = JSON.parse((await mh('GET', '/mh/api/state')).body); } catch (e) {}
  log('播种完成: 提供商 ' + (st.providers || []).length + ' · 模型 ' + (st.models || []).length + ' · 可用 ' + (st.stats || {}).healthy);
  return PID;
}

/* ---------- SSE 组装（客户端要流式时） ---------- */
function toSSE(j, model) {
  const id = (j && j.id) || ('chatcmpl-' + Date.now());
  const created = (j && j.created) || Math.floor(Date.now() / 1000);
  const msg = (j.choices && j.choices[0] && j.choices[0].message) || { role: 'assistant', content: '' };
  const mk = (delta, fin) => JSON.stringify({
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta, finish_reason: fin || null }]
  });
  return mk({ role: 'assistant' }) + '\n\n' +
    mk({ content: msg.content || '' }) + '\n\n' +
    mk({}, 'stop') + '\n\n' + 'data: [DONE]\n\n';
}

/* ---------- HTTP 服务 ---------- */
const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  const u = new URL(req.url, 'http://x');
  let p = u.pathname;
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1); // 去掉尾斜杠再按 /mh 判断
  let body = '';
  req.on('data', c => { body += c; if (body.length > 4e6) req.destroy(); });
  await new Promise(r => req.on('end', r));

  let clientJson = {}; try { clientJson = JSON.parse(body || '{}'); } catch (e) {}
  const wantStream = !!clientJson.stream;
  const isChat = /\/v1\/chat\/completions$/.test(p);

  /* 网关对话：内部强制非流式 + 无限轮 K 重试（上游中断永不回报 APP 端） */
  if (isChat) {
    const upBody = Object.assign({}, clientJson, { stream: false });
    const model = upBody.model;
    let attempt = 0;
    for (;;) {
      attempt++;
      const r = await mh('POST', '/v1/chat/completions', JSON.stringify(upBody), req.headers);
      const code = r.code;
      const up = lastUpstream;
      let j = {}; try { j = JSON.parse(r.body); } catch (e) {}
      const okUp = code === 200 && j && j.choices && j.choices.length;
      log('[chat] 第' + attempt + '次 → ' + code + (up ? ' · K=' + String(up.key).slice(-4) : '') +
        ' · ' + (Date.now() - t0) + 'ms' + (okUp ? ' ✓' : ' · ' + String(r.body || '').slice(0, 90)));
      if (okUp) {
        res.writeHead(200, { 'Content-Type': wantStream ? 'text/event-stream' : 'application/json' });
        if (wantStream) {
          res.end(toSSE(j, model));
        } else {
          res.end(r.body);
        }
        return;
      }
      // 客户端已断开 → 停止轮询
      if (res.writableEnded || res.destroyed || req.aborted) return;
      await new Promise(r2 => setTimeout(r2, 400)); // 换 K 前的呼吸间隔
      if (attempt >= 3) await new Promise(r2 => setTimeout(r2, 900)); // 连续失败稍作退让，但不会停
    }
  }

  /* 模型清单：先实时同步上游（客户端点刷新 = 拉上游最新，上游出啥就有啥） */
  if (p === '/v1/models') { await syncUpstream('/v1/models'); }

  /* 模型清单 / 面板 / 健康：也走多 K 轮询（models 429 就换 K 重拉） */
  const needRetry = !p.startsWith('/mh/api');
  let attempt = 0;
  for (;;) {
    attempt++;
    const r = await mh(req.method, p, body || undefined, req.headers);
    const j = r.body ? JSON.stringify(JSON.parse(r.body || '{}')).slice(0, 0) : null;
    log('[' + req.method + ' ' + p + '] 第' + attempt + '次 → ' + r.code);
    const ok = p.startsWith('/mh/api') ? true : (r.code === 200);
    if (ok || !needRetry || attempt > 6) {
      const hh = Object.assign({}, r.headers);
      delete hh['content-length']; delete hh['Content-Length'];
      res.writeHead(r.code, hh);
      res.end(r.body);
      return;
    }
    await new Promise(r2 => setTimeout(r2, 500));
  }
});

/* ---------- 启动 ---------- */
(async () => {
  log('ModelHub 本地网关启动 → http://0.0.0.0:' + PORT + '/v1');
  log('面板 → http://127.0.0.1:' + PORT + '/mh/');
  const pid = await seed();
  server.listen(PORT, '0.0.0.0', () => {
    log('监听中… 提供商 pid=' + pid);
    log('客户端填: Base URL http://127.0.0.1:' + PORT + '/v1  Key 随便填  模型随便选');
  });
})();