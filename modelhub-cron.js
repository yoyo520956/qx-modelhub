/*!
 * ModelHub v1.2.5 — Quantumult X 本地模型路由（rewrite 架构，不需要本地服务器）
 * 生成时间: 2026-12-02 09:04
 * 本文件由 build.py 自动生成，请勿直接编辑；改 src/ 后重新构建。
 */
var MH_VER_ = "1.2.5";
// ===== 公共逻辑 =====
/* ==========================================================================
 * ModelHub core —— 共享逻辑（被 panel / gateway / cron 三端复用）
 * 运行环境：Quantumult X 脚本引擎（JavaScriptCore）
 * 持久化：$prefs 单个 JSON 字符串
 * ========================================================================== */
var MH = (function () {
  var KEY = 'modelhub.state.v1';
  /* Agnes 三账号密钥 —— 同一家的免费额度，三个账号轮着用（模型名保持不变）
   * 顺序即轮巡顺序；任一账号 401/403/429 会自动冷却并切到下一个 */
  var KEY_AGNES_LIST = [
    'sk-21lAjV5PExy2f4DBKgkbL8pITcKTCtyWxGjiuLqaviJgJwhw',
    'sk-GvBHK8cXDDmBak9reQmzaW6AoK3EgjuI6UC9nJv2LsVuT3D8',
    'sk-XaGjXJS77FniRVmacdbsfUwf1OR4wtUxTSNtCFg4cV1HeS82'
  ];
  var KEY_AGNES = KEY_AGNES_LIST[2];
  var AGNES_KEY_VER = 3;   // 密钥集合版本：升级时把新内置密钥合并进去
  var MAXLOG = 200;
  var MAXCALL = 300;      // 请求明细条数

  function now() { return Date.now(); }

  function dflt() {
    return {
      v: 1, t: 0,
      providers: [],
      models: [],
      cfg: {
        strategy: 'latency', staleMin: 5, checkMin: 10,
        gwToken: '', timeoutMs: 60000, overrideModel: true, slidingCheck: false,
        checkMode: 'ping',
        autoRetry: true, retryMaxMin: 10, retryBaseMs: 1500,
        followUpstream: true
      },
      usage: null,
      logs: []
    };
  }

  function migrate(o) {
    var d = dflt();
    o = o || {};
    o.v = o.v || 1;
    o.providers = o.providers || [];
    o.models = o.models || [];
    o.logs = o.logs || [];
    o.t = o.t || 0;
    var c = o.cfg || {};
    for (var k in d.cfg) if (c[k] === undefined) c[k] = d.cfg[k];
    o.cfg = c;
    if (!o.usage || !o.usage.days) o.usage = { days: {}, models: {}, total: { p: 0, c: 0, t: 0, n: 0 } };
    if (!o.usage.days) o.usage.days = {};
    if (!o.usage.months) o.usage.months = {};
    if (!o.usage.h5) o.usage.h5 = {};
    if (!o.usage.calls) o.usage.calls = [];
    return o;
  }


  /* ===== Agnes 预置（每次 load 自动注入，幂等）=====
   * base 用 /v1（ModelHub 会拼 /models 与 /chat/completions）
   * 三账号同一家：keys[] 轮巡，模型名保持不变
   * 预置 4 个纯文本 chat 模型；上游新增/下线的模型由「跟随上游」自动增删
   */
  var AGNES = {
    id: 'p_agnes', name: 'Agnes 2.0', type: 'openai',
    base: 'https://api.agnes-ai.cn/v1'
  };
  var AGNES_CHAT = ['agnes-3.0-flash','agnes-2.5-flash','agnes-2.5-pro','agnes-3.0-pro'];

  function seedAgnes(st) {
    var p = null;
    for (var i = 0; i < st.providers.length; i++) if (st.providers[i].id === AGNES.id) { p = st.providers[i]; break; }
    if (!p) {
      p = { id: AGNES.id, name: AGNES.name, type: AGNES.type, base: AGNES.base,
            key: KEY_AGNES_LIST[0], keys: KEY_AGNES_LIST.slice(), keyStates: [], rr: 0,
            ok: null, lastErr: '', lastSync: 0, added: now() };
      st.providers.push(p);
    }
    // 密钥集合：首次内置；版本升级时把新内置密钥合并进去（保留用户自己加的）
    if (!p.keys || !p.keys.length) { p.keys = KEY_AGNES_LIST.slice(); p.key = p.keys[0]; }
    if (p.keySetVer !== AGNES_KEY_VER) {
      for (var kk = 0; kk < KEY_AGNES_LIST.length; kk++) {
        if (p.keys.indexOf(KEY_AGNES_LIST[kk]) < 0) p.keys.push(KEY_AGNES_LIST[kk]);
      }
      p.keySetVer = AGNES_KEY_VER;
    }
    if (!p.key || p.keys.indexOf(p.key) < 0) p.key = p.keys[0];
    if (!p.keyStates || !p.keyStates.length) p.keyStates = [];
    if (p.rr === undefined) p.rr = 0;
    var have = {};
    for (var m = 0; m < st.models.length; m++) have[st.models[m].id] = 1;
    for (var w = 0; w < AGNES_CHAT.length; w++) {
      var mid = AGNES.id + '::' + AGNES_CHAT[w];
      if (!have[mid]) st.models.push({
        id: mid, pid: AGNES.id, name: AGNES_CHAT[w], alias: '', enabled: true, auto: 1, upstream: 1,
        ok: null, lat: 0, checkedAt: 0, err: '', cooldown: 0, hits: 0, fails: 0, w: 1, p: 0, added: now()
      });
    }
  }

  var _st = null;
  function load() {
    if (_st) { seedAgnes(_st); return _st; }
    var st;
    try {
      var s = $prefs.valueForKey(KEY);
      st = s ? migrate(JSON.parse(s)) : dflt();
    } catch (e) { st = dflt(); }
    seedAgnes(st);
    _st = st;
    return st;
  }

  // 强制重读 $prefs（跨脚本写入后用）
  function reload() { _st = null; return load(); }

  function save(st) {
    try {
      if (st.logs && st.logs.length > MAXLOG) st.logs = st.logs.slice(-MAXLOG);
      if (st.usage && st.usage.calls && st.usage.calls.length > MAXCALL) st.usage.calls = st.usage.calls.slice(-MAXCALL);
      _st = st;
      return $prefs.setValueForKey(JSON.stringify(st), KEY);
    } catch (e) { return false; }
  }

  function log(st, msg) {
    st.logs = st.logs || [];
    st.logs.push({ t: now(), m: String(msg) });
    if (st.logs.length > MAXLOG) st.logs = st.logs.slice(-MAXLOG);
  }

  function uid(pfx) {
    return pfx + Math.random().toString(36).slice(2, 8) + now().toString(36).slice(-3);
  }

  function mask(k) {
    if (!k) return '—';
    if (k.length <= 8) return k.slice(0, 2) + '••••';
    return k.slice(0, 4) + '••••' + k.slice(-4);
  }

  function trimBase(b) {
    return String(b || '').trim().replace(/\/+$/, '');
  }

  function pOf(st, pid) {
    for (var i = 0; i < st.providers.length; i++) if (st.providers[i].id === pid) return st.providers[i];
    return null;
  }

  /* ---------- URL 构造 ---------- */
  function urlModels(p) {
    var b = trimBase(p.base);
    if (p.type === 'gemini') return b + '/models?key=' + encodeURIComponent(p.key);
    return b + '/models';
  }

  function urlChat(p) {
    var b = trimBase(p.base);
    if (p.type === 'anthropic') return b + '/messages';
    if (p.type === 'gemini') return b; // 单独拼
    return b + '/chat/completions';
  }

  function urlGemini(p, model) {
    return trimBase(p.base) + '/models/' + encodeURIComponent(model) +
      ':generateContent?key=' + encodeURIComponent(p.key);
  }

  /* ---------- 多账号密钥轮巡 ---------- */
  function keysOf(p) {
    if (!p) return [];
    var ks = [];
    if (p.keys && p.keys.length) ks = p.keys.slice();
    if (p.key && ks.indexOf(p.key) < 0) ks.unshift(p.key);
    var out = [];
    for (var i = 0; i < ks.length; i++) {
      var k = String(ks[i] || '').trim();
      if (k && out.indexOf(k) < 0) out.push(k);
    }
    return out;
  }

  function keyStates(p) {
    if (!p) return [];
    if (!p.keyStates || !p.keyStates.length) p.keyStates = [];
    var n = keysOf(p).length;
    for (var i = 0; i < n; i++) {
      if (!p.keyStates[i]) p.keyStates[i] = { ok: null, fails: 0, cooldown: 0, err: '', hits: 0, last: 0 };
    }
    p.keyStates.length = n;
    return p.keyStates;
  }

  // 轮巡取下一个可用账号；全部在冷却时返回最早解冻的那个（-1 = 一个 key 都没有）
  function keyPick(p, skip) {
    var ks = keysOf(p);
    if (!ks.length) return -1;
    var t = now(), sts = keyStates(p);
    var start = (p.rr || 0) % ks.length;
    for (var i = 0; i < ks.length; i++) {
      var idx = (start + i) % ks.length;
      if (skip && skip.indexOf(idx) >= 0) continue;
      var s = sts[idx];
      if (s.cooldown && s.cooldown > t) continue;
      p.rr = (idx + 1) % ks.length;
      s.hits = (s.hits || 0) + 1;
      s.last = t;
      return idx;
    }
    var best = -1, bt = Infinity;
    for (var j = 0; j < ks.length; j++) {
      if (skip && skip.indexOf(j) >= 0) continue;
      var c = sts[j].cooldown || 0;
      if (c < bt) { bt = c; best = j; }
    }
    return best;
  }

  // 账号失败分级冷却：401/403 长时间休，429 指数退避，5xx/网络短暂冷却
  function keyFail(p, idx, status, msg) {
    var sts = keyStates(p);
    var s = sts[idx];
    if (!s) return;
    s.fails = (s.fails || 0) + 1;
    s.ok = false;
    s.err = msg || ('HTTP ' + status);
    var cd;
    // 429 冷却上限 20 秒（轮巡才是主力，退避只是别去硬刚）
    if (status === 401 || status === 403) cd = 10 * 60000;
    else if (status === 429) cd = Math.min(20000, 4000 * Math.pow(2, Math.min(4, s.fails - 1)));
    else cd = Math.min(30000, 4000 * Math.pow(2, Math.min(3, s.fails - 1)));
    s.cooldown = now() + cd;
  }

  function keyOk(p, idx) {
    var sts = keyStates(p);
    var s = sts[idx];
    if (!s) return;
    s.ok = true; s.fails = 0; s.cooldown = 0; s.err = ''; s.last = now();
  }

  /* ---------- 请求头 ---------- */
  function authHeaders(p, keyIdx) {
    var h = { 'Content-Type': 'application/json' };
    var key = p.key;
    if (keyIdx !== undefined && keyIdx !== null && keyIdx >= 0) {
      var ks = keysOf(p);
      if (ks[keyIdx]) key = ks[keyIdx];
    }
    if (p.type === 'anthropic') {
      h['x-api-key'] = key;
      h['anthropic-version'] = '2023-06-01';
    } else if (p.type === 'gemini') {
      h['x-goog-api-key'] = key;
    } else {
      h['Authorization'] = 'Bearer ' + key;
    }
    return h;
  }

  /* ---------- 请求体 ---------- */
  function bodyChat(p, model, promptTxt, maxTok) {
    if (p.type === 'anthropic') {
      return JSON.stringify({
        model: model, max_tokens: maxTok || 1,
        messages: [{ role: 'user', content: promptTxt || 'hi' }]
      });
    }
    if (p.type === 'gemini') {
      return JSON.stringify({
        contents: [{ parts: [{ text: promptTxt || 'hi' }] }],
        generationConfig: { maxOutputTokens: maxTok || 1 }
      });
    }
    return JSON.stringify({
      model: model, max_tokens: maxTok || 1, stream: false,
      messages: [{ role: 'user', content: promptTxt || 'hi' }]
    });
  }

  /* ---------- 轻量 base64 ---------- */
  var B64C = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function fromB64(s) {
    s = String(s).replace(/[\r\n\s]/g, '').replace(/-/g, '+').replace(/_/g, '/');
    var out = '', i = 0;
    while (i < s.length) {
      var e1 = B64C.indexOf(s.charAt(i++));
      var e2 = B64C.indexOf(s.charAt(i++));
      var e3 = B64C.indexOf(s.charAt(i++));
      var e4 = B64C.indexOf(s.charAt(i++));
      out += String.fromCharCode((e1 << 2) | (e2 >> 4));
      if (e3 > -1) out += String.fromCharCode(((e2 & 15) << 4) | (e3 >> 2));
      if (e4 > -1) out += String.fromCharCode(((e3 & 3) << 6) | e4);
    }
    // UTF-8 -> string
    try { return decodeURIComponent(escape(out)); } catch (e) { return out; }
  }

  // 从 $request 里拿 JSON 对象（兼容明文 / base64）
  function reqJson(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(raw); } catch (e) { }
    try { return JSON.parse(fromB64(raw)); } catch (e) { }
    return null;
  }

  /* ---------- 解析上游响应 ---------- */
  function parseModels(p, body) {
    var out = [];
    try {
      var j = JSON.parse(body);
      if (p.type === 'gemini') {
        var arr = j.models || [];
        for (var i = 0; i < arr.length; i++) {
          var n = arr[i].name || '';
          n = n.replace(/^models\//, '');
          var methods = arr[i].supportedGenerationMethods || [];
          if (methods.length && methods.indexOf('generateContent') < 0) continue;
          if (n) out.push(n);
        }
      } else {
        var d = j.data || j.models || j;
        if (Array.isArray(d)) {
          for (var k = 0; k < d.length; k++) {
            var id = d[k].id || d[k].name || d[k].model;
            if (id) out.push(String(id).replace(/^models\//, ''));
          }
        }
      }
    } catch (e) { }
    return out;
  }

  /* ---------- 结果提取（统一成文本） ---------- */
  function extractText(p, j) {
    if (!j) return '';
    if (p.type === 'anthropic') {
      var c = j.content || [];
      var s = '';
      for (var i = 0; i < c.length; i++) if (c[i].text) s += c[i].text;
      return s;
    }
    if (p.type === 'gemini') {
      var cands = j.candidates || [];
      if (!cands.length) return '';
      var parts = (cands[0].content || {}).parts || [];
      var t = '';
      for (var k = 0; k < parts.length; k++) if (parts[k].text) t += parts[k].text;
      return t;
    }
    var ch = j.choices || [];
    if (ch.length && ch[0].message) return ch[0].message.content || '';
    return '';
  }

  function errText(status, body) {
    var t = '';
    try {
      var j = JSON.parse(body);
      t = (j.error && (j.error.message || j.error.code)) || j.message || j.msg || '';
    } catch (e) { t = ''; }
    if (!t) t = String(body || '').slice(0, 120);
    return 'HTTP ' + status + (t ? ' · ' + t : '');
  }

  /* ---------- 模型发现（多账号合并） ---------- */
  // cb(err, models[]) —— 逐个账号拉取并取并集，三份清单拼一份；
  // 每个账号的成败写进 keyStates，顺便完成账号健康体检
  function discover(p, cb) {
    var ks = keysOf(p);
    if (!ks.length) return cb('没有可用的 Key');
    var union = [], anyOk = false, lastErr = '', i = 0;
    function step() {
      if (i >= ks.length) {
        if (anyOk && union.length) return cb(null, union);
        return cb(lastErr || '全部账号都拉取失败');
      }
      var idx = i++;
      var req = { url: urlModels(p), method: 'GET', headers: authHeaders(p, idx) };
      $task.fetch(req).then(function (r) {
        if (r.statusCode === 200) {
          var ms2 = parseModels(p, r.body);
          if (ms2.length) {
            anyOk = true;
            keyOk(p, idx);
            for (var k = 0; k < ms2.length; k++) if (union.indexOf(ms2[k]) < 0) union.push(ms2[k]);
          } else {
            lastErr = '接口返回 200 但没有模型字段';
            keyFail(p, idx, 200, lastErr);
          }
        } else {
          lastErr = errText(r.statusCode, r.body);
          keyFail(p, idx, r.statusCode, lastErr);
        }
        step();
      }, function (e) {
        lastErr = '连接失败: ' + ((e && e.error) || '未知');
        keyFail(p, idx, 0, lastErr);
        step();
      });
    }
    step();
  }

  /* ---------- 健康探测（单账号失败自动换账号） ---------- */
  // cb(err, latencyMs)
  function probe(p, model, mode, cb) {
    var ks = keysOf(p);
    if (!ks.length) return cb('没有可用的 Key', 0);
    var tried = [];
    attempt();
    function attempt() {
      var idx = keyPick(p, tried);
      if (idx < 0) return cb('没有可用的 Key', 0);
      tried.push(idx);
      var t0 = now();
      function failIdx(status, msg) {
        keyFail(p, idx, status, msg);
        // 账号级错误（401/403/429）→ 换下一个账号再试
        if ((status === 401 || status === 403 || status === 429) && tried.length < ks.length) return attempt();
        cb(msg, 0);
      }
      if (mode === 'models') {
        var req0 = { url: urlModels(p), method: 'GET', headers: authHeaders(p, idx) };
        $task.fetch(req0).then(function (r) {
          if (r.statusCode !== 200) return failIdx(r.statusCode, errText(r.statusCode, r.body));
          var ms2 = parseModels(p, r.body);
          if (ms2.length && ms2.indexOf(model) < 0) return failIdx(200, '列表里没有这个模型');
          keyOk(p, idx);
          cb(null, now() - t0);
        }, function (e) { failIdx(0, '连接失败: ' + ((e && e.error) || '未知')); });
        return;
      }
      var url = (p.type === 'gemini') ? urlGemini(p, model) : urlChat(p);
      var req = { url: url, method: 'POST', headers: authHeaders(p, idx), body: bodyChat(p, model, 'hi', 1) };
      $task.fetch(req).then(function (r) {
        var lat = now() - t0;
        if (r.statusCode >= 200 && r.statusCode < 300) { keyOk(p, idx); return cb(null, lat); }
        failIdx(r.statusCode, errText(r.statusCode, r.body));
      }, function (e) { failIdx(0, '连接失败: ' + ((e && e.error) || '未知')); });
    }
  }

  /* ---------- 模型跟随上游 ---------- */
  function isMediaModel(name) {
    return /image|video|audio|tts|voice|speech|embedding|rerank/i.test(String(name || ''));
  }

  // 把上游返回的清单同步进池子：新模型自动启用，上游下线的自动停用（不删，保留历史统计）
  function syncModels(st, pid, list, auto) {
    var p = pOf(st, pid);
    if (!p) return { added: 0, disabled: 0 };
    var seen = {}, i, j;
    list = list || [];
    for (i = 0; i < list.length; i++) seen[String(list[i])] = 1;
    var added = 0, disabled = 0;
    for (i = 0; i < st.models.length; i++) {
      var m = st.models[i];
      if (m.pid !== pid) continue;
      if (!seen[m.name]) {
        if (m.auto && m.enabled) { m.enabled = false; disabled++; }
        continue;
      }
      m.upstream = 1;
    }
    for (i = 0; i < list.length; i++) {
      var name = String(list[i]);
      var id = pid + '::' + name;
      var exist = null;
      for (j = 0; j < st.models.length; j++) if (st.models[j].id === id) { exist = st.models[j]; break; }
      if (exist) { exist.upstream = 1; if (auto) exist.auto = 1; continue; }
      st.models.push({
        id: id, pid: pid, name: name, alias: '', enabled: !isMediaModel(name),
        auto: auto ? 1 : 0, upstream: 1, ok: null, lat: 0, checkedAt: 0, err: '', cooldown: 0,
        hits: 0, fails: 0, w: 1, p: 0, added: now()
      });
      added++;
    }
    return { added: added, disabled: disabled };
  }

  /* ---------- 记录探测结果 ---------- */
  function applyProbe(st, m, err, lat) {
    m.checkedAt = now();
    if (err) {
      m.ok = false; m.err = err; m.fails = (m.fails || 0) + 1;
      m.lat = 999999; // 失败模型排到最后，避免"全坏"时又被优先"
      m.failAt = now();
      // 首次失败即冷却，指数退避 30s→60s→120s…上限 30 分钟
      var cool = Math.min(1800000, 30000 * Math.pow(2, Math.min(6, m.fails - 1)));
      m.cooldown = now() + cool;
    } else {
      m.ok = true; m.err = ''; m.fails = 0; m.cooldown = 0; m.lat = lat || 0;
    }
  }

  /* ---------- Token 用量统计 ---------- */
  function zero() { return { p: 0, c: 0, t: 0, n: 0 }; }

  function dayKey(t) {
    var d = new Date(t === undefined ? now() : t);
    var m = d.getMonth() + 1, dd = d.getDate();
    return d.getFullYear() + '-' + (m < 10 ? '0' + m : m) + '-' + (dd < 10 ? '0' + dd : dd);
  }

  function addU(a, b) {
    a.p += b.p || 0; a.c += b.c || 0; a.t += b.t || 0; a.n += b.n || 0;
    return a;
  }

  // 一次请求记一笔（extra = {ms, retries, ok}；失败也记流水，token 聚合永久保留）
  function recordUsage(st, mid, u, extra) {
    extra = extra || {};
    if (!st.usage || !st.usage.days) st.usage = { days: {}, models: {}, total: zero(), months: {}, h5: {}, calls: [] };
    if (!st.usage.months) st.usage.months = {};
    if (!st.usage.h5) st.usage.h5 = {};
    if (!st.usage.calls) st.usage.calls = [];
    u = u || {};
    var p = u.prompt_tokens || 0, c = u.completion_tokens || 0, t = u.total_tokens || (p + c);
    if (t) {
      // 5 小时桶（UTC 对齐，永久保留）
      var b = Math.floor(now() / 18000000);
      st.usage.h5[b] = addU(st.usage.h5[b] || zero(), { p: p, c: c, t: t, n: 1 });
      // 日（永久保留，不再 120 天裁剪）
      var k = dayKey();
      st.usage.days[k] = addU(st.usage.days[k] || zero(), { p: p, c: c, t: t, n: 1 });
      // 月汇总（永久保留）
      var mk = k.slice(0, 7);
      st.usage.months[mk] = addU(st.usage.months[mk] || zero(), { p: p, c: c, t: t, n: 1 });
      if (mid) st.usage.models[mid] = addU(st.usage.models[mid] || zero(), { p: p, c: c, t: t, n: 1 });
      st.usage.total = addU(st.usage.total || zero(), { p: p, c: c, t: t, n: 1 });
    }
    // 调用流水（环形 300 条；聚合统计永久保留）
    st.usage.calls.push({
      t: now(), m: mid || '', tok: t, ms: extra.ms || 0, r: extra.retries || 0,
      ok: extra.ok === false ? 0 : 1,
      pid: extra.pid || '', pname: extra.pname || '', model: extra.model || '',
      slot: extra.slot === undefined ? -1 : extra.slot,
      status: extra.status || 0, url: extra.url || '', key: extra.key || ''
    });
    if (st.usage.calls.length > MAXCALL) st.usage.calls = st.usage.calls.slice(-MAXCALL);
    return true;
  }

  function sumDays(st, n) {
    var out = zero(), days = (st.usage && st.usage.days) || {};
    for (var i = 0; i < n; i++) {
      var d = days[dayKey(now() - i * 86400000)];
      if (d) addU(out, d);
    }
    return out;
  }

  function usageStats(st) {
    var u = st.usage || { days: {}, models: {}, total: zero() };
    var byDay = [];
    for (var i = 13; i >= 0; i--) {
      var k = dayKey(now() - i * 86400000);
      var d = u.days[k] || zero();
      byDay.push({ d: k.slice(5), t: d.t, n: d.n });
    }
    var tops = [];
    for (var id in (u.models || {})) {
      var mm = u.models[id];
      tops.push({ id: id, name: id.indexOf('::') >= 0 ? id.split('::')[1] : id, t: mm.t, n: mm.n });
    }
    tops.sort(function (a, b) { return b.t - a.t; });
    // 本周（周一开始）
    var dow = (new Date(now()).getDay() + 6) % 7; // 0=周一
    var weekISO = zero();
    for (var wi = 0; wi <= dow; wi++) addU(weekISO, u.days[dayKey(now() - (dow - wi) * 86400000)] || zero());

    return {
      today: u.days[dayKey()] || zero(),
      yesterday: u.days[dayKey(now() - 86400000)] || zero(),
      week: sumDays(st, 7),
      weekISO: weekISO,
      month: sumDays(st, 30),
      monthCal: (u.months || {})[dayKey().slice(0, 7)] || zero(),
      total: u.total || zero(),
      byDay: byDay,
      tops: tops.slice(0, 6),
      // 5 小时窗口
      w5h: (u.h5 || {})[Math.floor(now() / 18000000)] || zero(),
      by5h: (function () {
        var out = [], cur = Math.floor(now() / 18000000), h = u.h5 || {};
        for (var i = 0; i < 24; i++) {
          var bk = cur - (23 - i), d = h[bk] || zero();
          out.push({ b: bk, t: d.t, n: d.n });
        }
        return out;
      })(),
      // 105 天热力网格（GitHub 风）
      grid: (function () {
        var out = [];
        for (var g = 104; g >= 0; g--) {
          var kk = dayKey(now() - g * 86400000);
          var dd = u.days[kk] || zero();
          out.push({ d: kk.slice(5), t: dd.t, n: dd.n });
        }
        return out;
      })(),
      activeDays: (function () {
        var c = 0;
        for (var k2 in u.days) if ((u.days[k2].t || 0) > 0) c++;
        return c;
      })(),
      recentCalls: (u.calls || []).slice(-50),
      totalCalls: (u.total || zero()).n || 0
    };
  }

  /* ---------- 路由：纯内存计算，零网络 ---------- */
  // 排序用延迟：失败的最差；未测量的视为"未知"，排在已测量之后但优于失败
  function latOf(m) {
    if (m.ok === false) return 999999;
    var l = m.lat | 0;
    return l > 0 ? l : 999998;
  }

  // 统一比较：健康优先 → 失败次数少优先 → 延迟低优先
  function cmp(a, b) {
    var ao = a.ok === true ? 0 : 1, bo = b.ok === true ? 0 : 1;
    if (ao !== bo) return ao - bo;
    if (ao === 1) {
      var af = a.fails || 0, bf = b.fails || 0;
      if (af !== bf) return af - bf;
    }
    return latOf(a) - latOf(b);
  }

  function rank(st, pool) {
    var s = st.cfg.strategy || 'latency';
    var healthy = [], others = [];
    for (var i = 0; i < pool.length; i++) (pool[i].ok === true ? healthy : others).push(pool[i]);
    var list = healthy.length ? healthy : others;

    if (s === 'priority') {
      list.sort(function (a, b) { return (b.p || 0) - (a.p || 0) || cmp(a, b); });
    } else if (s === 'weight') {
      var tot = 0, i2;
      for (i2 = 0; i2 < list.length; i2++) tot += Math.max(1, list[i2].w || 1);
      var r = Math.random() * tot, acc = 0;
      for (i2 = 0; i2 < list.length; i2++) {
        acc += Math.max(1, list[i2].w || 1);
        if (r <= acc) return [list[i2]].concat(list.slice(0, i2), list.slice(i2 + 1));
      }
    } else if (s === 'rr') {
      // 用 hits 做游标；时间兜底保证长时间无写入也能轮换
      list.sort(function (a, b) {
        return ((a.hits || 0) % 997) - ((b.hits || 0) % 997) ||
          (Math.floor(now() / 3000) % 2 ? -1 : 1) * (cmp(a, b));
      });
    } else {
      list.sort(function (a, b) {
        return cmp(a, b);
      });
    }
    return list;
  }

  function candidates(st, want) {
    var t = now(), out = [];
    for (var i = 0; i < st.models.length; i++) {
      var m = st.models[i];
      if (!m.enabled) continue;
      if (m.cooldown && m.cooldown > t) continue;
      if (!pOf(st, m.pid)) continue;
      out.push(m);
    }
    if (want) {
      var exact = [];
      var wl = String(want).toLowerCase();
      for (var k = 0; k < out.length; k++) {
        var mm = out[k];
        if (mm.name === want || (mm.alias && mm.alias === want) ||
          String(mm.name).toLowerCase() === wl || (mm.alias && String(mm.alias).toLowerCase() === wl)) exact.push(mm);
      }
      if (exact.length) return exact;
    }
    return out;
  }

  function pick(st, want) {
    var c = candidates(st, want);
    if (!c.length) return null;
    var r = rank(st, c);
    return r.length ? r[0] : null;
  }

  function isStale(st, m) {
    var lim = (st.cfg.staleMin || 5) * 60000;
    return !m.checkedAt || (now() - m.checkedAt) > lim;
  }

  /* ---------- 对外暴露的名字（客户端可见） ---------- */
  function publicName(m) { return m.alias || m.name; }

  function enabledModels(st) {
    var out = [];
    for (var i = 0; i < st.models.length; i++) if (st.models[i].enabled) out.push(st.models[i]);
    return out;
  }

  function stats(st) {
    var total = st.models.length, en = 0, ok = 0, fastest = '', fm = 0;
    for (var i = 0; i < st.models.length; i++) {
      var m = st.models[i];
      if (!m.enabled) continue;
      en++;
      if (m.ok === true) {
        ok++;
        if (!fm || (m.lat && m.lat < fm)) { fm = m.lat || 0; fastest = publicName(m); }
      }
    }
    return { total: total, enabled: en, healthy: ok, providers: st.providers.length, fastest: fastest, fastestMs: fm };
  }

  /* ---------- 面板视图 ---------- */
  function view(st) {
    var t = now();
    return {
      ok: true,
      cfg: st.cfg,
      gwBase: gwBase(),
      stats: stats(st),
      providers: st.providers.map(function (p) {
        var n = 0, en = 0;
        for (var i = 0; i < st.models.length; i++) {
          if (st.models[i].pid === p.id) { n++; if (st.models[i].enabled) en++; }
        }
        var ks = keysOf(p), sts = keyStates(p), kslots = [];
        for (var k = 0; k < ks.length; k++) {
          var ks2 = sts[k] || {};
          kslots.push({
            i: k + 1, mask: mask(ks[k]),
            ok: (ks2.ok === undefined ? null : ks2.ok),
            fails: ks2.fails || 0, cooldown: ks2.cooldown || 0,
            err: ks2.err || '', hits: ks2.hits || 0, last: ks2.last || 0
          });
        }
        return {
          id: p.id, name: p.name, type: p.type, base: p.base,
          keyMask: mask(ks[0] || p.key), keyCount: ks.length, keys: kslots, rr: p.rr || 0,
          ok: p.ok, lastErr: p.lastErr || '', models: n, enabled: en, lastSync: p.lastSync || 0
        };
      }),
      models: st.models.map(function (m) {
        var p = pOf(st, m.pid);
        return {
          id: m.id, pid: m.pid, pname: p ? p.name : '(已删除)',
          name: m.name, alias: m.alias || '', enabled: !!m.enabled,
          ok: m.ok, lat: m.lat || 0, checkedAt: m.checkedAt || 0,
          err: m.err || '', cooldown: m.cooldown || 0,
          hits: m.hits || 0, fails: m.fails || 0, w: m.w || 1, p: m.p || 0
        };
      }),
      usage: usageStats(st),
      logs: st.logs || [],
      requests: ((st.usage || {}).calls || []).slice(-200),
      now: t
    };
  }

  function gwBase() {
    try {
      var u = String($request.url || '');
      var m = /^(https?:\/\/[^\/]+)/.exec(u);
      if (m) return m[1] + '/v1';
    } catch (e) { }
    return 'https://mh.qx/v1';
  }


  /* ---------- 可复制的用量报告（全窗口）---------- */
  function fmtT(n) {
    n = n || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e4) return (n / 1e3).toFixed(1) + 'k';
    return String(n);
  }
  function usageCopy(st) {
    var u = usageStats(st);
    var L = [];
    L.push('【ModelHub 用量报告】' + dayKey());
    L.push('每5小时(当前窗口): ' + fmtT(u.w5h.t) + ' tokens / ' + u.w5h.n + ' 次');
    L.push('每日(今日): ' + fmtT(u.today.t) + ' tokens / ' + u.today.n + ' 次');
    L.push('每周(本周起周一): ' + fmtT(u.weekISO.t) + ' tokens / ' + u.weekISO.n + ' 次');
    L.push('每月(本月): ' + fmtT(u.monthCal.t) + ' tokens / ' + u.monthCal.n + ' 次');
    L.push('近 7 天: ' + fmtT(u.week.t) + ' tokens / ' + u.week.n + ' 次');
    L.push('近 30 天: ' + fmtT(u.month.t) + ' tokens / ' + u.month.n + ' 次');
    L.push('总共: ' + fmtT(u.total.t) + ' tokens / ' + u.total.n + ' 次 · 活跃 ' + u.activeDays + ' 天');
    L.push('每天明细(近 14 天):');
    byDayLines(u.byDay).forEach(function (x) { L.push('  ' + x); });
    if (u.tops.length) {
      L.push('模型 Top:');
      u.tops.slice(0, 6).forEach(function (x) {
        L.push('  ' + x.name + ': ' + fmtT(x.t) + ' tokens / ' + x.n + ' 次');
      });
    }
    return L.join('\n');
  }
  function usageDaily(st) {
    // 任务通知：全窗口摘要
    var u = usageStats(st);
    var L = [];
    L.push('每5小时: ' + fmtT(u.w5h.t) + ' tok / ' + u.w5h.n + ' 次');
    L.push('今日: ' + fmtT(u.today.t) + ' tok / ' + u.today.n + ' 次');
    L.push('本周(周一): ' + fmtT(u.weekISO.t) + ' tok / ' + u.weekISO.n + ' 次');
    L.push('本月: ' + fmtT(u.monthCal.t) + ' tok / ' + u.monthCal.n + ' 次');
    L.push('近7天: ' + fmtT(u.week.t) + ' tok / ' + u.week.n + ' 次');
    L.push('总共: ' + fmtT(u.total.t) + ' tok / ' + u.total.n + ' 次 · 活跃 ' + u.activeDays + ' 天');
    if (u.tops.length) {
      L.push('模型 Top3:');
      u.tops.slice(0, 3).forEach(function (x) { L.push('  ' + x.name + ' ' + fmtT(x.t) + ' tok / ' + x.n + ' 次'); });
    }
    return L.join('\n');
  }
  function byDayLines(rows) {
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      var x = rows[i];
      out.push(x.d + ': ' + (x.t ? fmtT(x.t) + ' tokens / ' + x.n + ' 次' : '无用量'));
    }
    return out;
  }

  return {
    KEY: KEY, MH_VER_: (typeof MH_VER_ !== 'undefined' ? MH_VER_ : ''), KEY_AGNES_LIST: KEY_AGNES_LIST, now: now, dflt: dflt, load: load, save: save, reload: reload, log: log, uid: uid,
    mask: mask, trimBase: trimBase, pOf: pOf,
    keysOf: keysOf, keyStates: keyStates, keyPick: keyPick, keyFail: keyFail, keyOk: keyOk,
    urlModels: urlModels, urlChat: urlChat, urlGemini: urlGemini,
    authHeaders: authHeaders, bodyChat: bodyChat, reqJson: reqJson, fromB64: fromB64,
    parseModels: parseModels, extractText: extractText, errText: errText,
    discover: discover, probe: probe, applyProbe: applyProbe, syncModels: syncModels, isMediaModel: isMediaModel,
    usageCopy: usageCopy, usageDaily: usageDaily, fmtT: fmtT,
    recordUsage: recordUsage, usageStats: usageStats, dayKey: dayKey,
    rank: rank, candidates: candidates, pick: pick, isStale: isStale,
    publicName: publicName, enabledModels: enabledModels, stats: stats,
    view: view, gwBase: gwBase
  };
})();


// ===== 探活 =====
/* ==========================================================================
 * ModelHub cron —— 定时探活（[task_local]）
 * 把每个已启用模型的延迟/成败写进 $prefs，供网关零网络秒选。
 * ========================================================================== */

function MH_CRON() {
  function done() { try { $done(); } catch (e) { } }

  /* 1) 先「跟随上游」刷新模型清单（上游新增/下线的模型自动同步），再逐个探活 */
  var st0 = MH.load();
  var staleMs = (st0.cfg.staleMin || 5) * 60000;
  var todo = [];
  if (st0.cfg.followUpstream !== false) {
    for (var i = 0; i < st0.providers.length && todo.length < 4; i++) {
      var p = st0.providers[i];
      if (!MH.keysOf(p).length) continue;
      if (!p.lastSync || (MH.now() - p.lastSync) > staleMs) todo.push(p.id);
    }
  }
  if (!todo.length) return probeAll();

  var k = 0;
  (function nextSync() {
    if (k >= todo.length) return probeAll();
    var pid = todo[k++];
    var s1 = MH.load();
    var p1 = MH.pOf(s1, pid);
    if (!p1) return nextSync();
    MH.discover(p1, function (err, list) {
      var s2 = MH.load();
      var p2 = MH.pOf(s2, pid);
      if (p2) { p2.lastSync = MH.now(); p2.ok = !err; p2.lastErr = err || ''; }
      if (!err && list && list.length) {
        var r = MH.syncModels(s2, pid, list, true);
        if (r.added || r.disabled) {
          MH.log(s2, '[cron] ' + p2.name + ' 模型跟随上游：新增 ' + r.added + ' · 下线停用 ' + r.disabled);
        } else {
          MH.log(s2, '[cron] ' + p2.name + ' 上游清单已同步（' + list.length + ' 个，无变化）');
        }
      } else if (err) {
        MH.log(s2, '[cron] ' + p2.name + ' 上游清单同步失败: ' + err);
      }
      MH.save(s2);
      nextSync();
    });
  })();

  /* 2) 探活：把每个已启用模型的延迟/成败写进 $prefs，供网关零网络秒选 */
  function probeAll() {
    var st = MH.load();
    var mode = st.cfg.checkMode || 'ping';
    var list = [];
    for (var q = 0; q < st.models.length; q++) {
      var m2 = st.models[q];
      if (!m2.enabled) continue;
      if (!MH.pOf(st, m2.pid)) continue;
      list.push({ id: m2.id, pid: m2.pid, name: m2.name });
    }
    if (!list.length) {
      MH.log(st, '[cron] 没有已启用的模型，跳过探活');
      MH.save(st);
      return done();
    }
    var results = {};
    var idx = 0, running = 0, doneN = 0;
    var LIMIT = 4;
    var before = MH.stats(st);
    function finish() {
      var s2 = MH.load();
      for (var j = 0; j < s2.models.length; j++) {
        var mm = s2.models[j];
        var r = results[mm.id];
        if (!r) continue;
        MH.applyProbe(s2, mm, r.err, r.lat);
      }
      var after = MH.stats(s2);
      MH.log(s2, '[cron] ' + list.length + ' 个模型探活完成，' + after.healthy + ' 可用');
      // 全部挂掉才通知，避免打扰
      if (after.healthy === 0 && before.healthy > 0) {
        try { $notify('ModelHub', '所有模型都不可用', '请打开面板检查账号或网络'); } catch (e) { }
      }
      MH.save(s2);
      done();
    }
    function next() {
      if (doneN >= list.length) return finish();
      if (running >= LIMIT || idx >= list.length) return;
      var task = list[idx++];
      running++;
      (function (task) {
        var p = MH.pOf(st, task.pid);
        if (!p) { results[task.id] = { err: '提供商已删除', lat: 0 }; running--; doneN++; return next(); }
        MH.probe(p, task.name, mode, function (err, lat) {
          results[task.id] = { err: err || '', lat: lat || 0 };
          running--; doneN++;
          next();
        });
      })(task);
      next();
    }
    next();
  }
}


MH_CRON();
