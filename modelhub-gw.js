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


// ===== 网关 =====
/* ==========================================================================
 * ModelHub gateway —— OpenAI 兼容网关
 * 路径前缀 /v1/  →  http://127.0.0.1:9999/v1
 *   GET  /v1/models             模型清单（别名优先）
 *   POST /v1/chat/completions   对话（自动路由）
 *   POST /v1/completions        兼容旧接口
 *   GET  /v1/health             运行状态
 * ========================================================================== */

function MH_GW() {
  var answered = false;
  function reply(obj) { if (answered) return; answered = true; $done(obj); }

  function H(c) {
    var h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'Close', 'Access-Control-Allow-Origin': '*' };
    if (c) for (var k in c) h[k] = c[k];
    return h;
  }
  function json(o, code) {
    reply({ status: 'HTTP/1.1 ' + (code || 200) + ' OK', headers: H(), body: JSON.stringify(o) });
  }
  function oaiErr(msg, code, type) {
    json({ error: { message: String(msg), type: type || 'gateway_error', code: code || null } }, code || 500);
  }

  var rawPath = ($request.path || '/');
  var qi = rawPath.indexOf('?');
  var path = (qi >= 0 ? rawPath.slice(0, qi) : rawPath).replace(/\/+$/, '');
  path = path.replace(/^\/mh\/v1(?=\/|$)/, '').replace(/^\/v1(?=\/|$)/, '') || '/';
  var method = ($request.method || 'GET').toUpperCase();

  var st = MH.load();

  /* ---------------- 鉴权 ---------------- */
  var tok = String(st.cfg.gwToken || '').trim();
  if (tok) {
    var hd = $request.headers || {};
    var got = hd['Authorization'] || hd['authorization'] || hd['x-api-key'] || hd['X-Api-Key'] || '';
    got = String(got).replace(/^Bearer\s+/i, '').trim();
    if (got !== tok) return oaiErr('Invalid API key', 401, 'invalid_request_error');
  }

  /* ---------------- 健康 ---------------- */
  if (path === '/health' || path === '') {
    var s = MH.stats(st);
    return json({
      ok: true, healthy: s.healthy, enabled: s.enabled, total: s.total,
      strategy: st.cfg.strategy, fastest: s.fastest, fastestMs: s.fastestMs,
      at: MH.now()
    });
  }

  /* ---------------- 模型清单 ----------------
   * 跟随上游：清单过期时先现场拉一次上游（最多 12 秒），再把最新池子返回。
   * 客户端（ChatBox / OpenCat 等）点「拉取模型」就能拿到上游当前全部模型。 */
  var modelListServed = false;
  function replyModels() {
    if (modelListServed) return;
    modelListServed = true;
    var s3 = MH.load();
    var data = [], seen = {};
    for (var i = 0; i < s3.models.length; i++) {
      var m = s3.models[i];
      if (!m.enabled) continue;
      if (!MH.pOf(s3, m.pid)) continue;
      var id = MH.publicName(m);
      if (seen[id]) continue;
      seen[id] = 1;
      var p = MH.pOf(s3, m.pid);
      data.push({ id: id, object: 'model', created: 0, owned_by: p ? p.name : 'modelhub' });
    }
    return json({ object: 'list', data: data });
  }

  function refreshModels(st0, cb) {
    var ps = st0.providers.slice(0, 4);
    var i = 0;
    (function next() {
      if (i >= ps.length) return cb();
      var p = ps[i++];
      MH.discover(p, function (err, list) {
        var s2 = MH.load();
        var p2 = MH.pOf(s2, p.id);
        if (p2) { p2.lastSync = MH.now(); p2.ok = !err; p2.lastErr = err || ''; }
        if (!err && list && list.length) MH.syncModels(s2, p.id, list, true);
        MH.save(s2);
        next();
      });
    })();
  }

  if (path === '/models' && method === 'GET') {
    var staleMs = (st.cfg.staleMin || 5) * 60000;
    var needFresh = false;
    for (var fi = 0; fi < st.providers.length; fi++) {
      var pp = st.providers[fi];
      if (!MH.keysOf(pp).length) continue;
      if (!pp.lastSync || (MH.now() - pp.lastSync) > staleMs) { needFresh = true; break; }
    }
    if (needFresh && st.cfg.followUpstream !== false) {
      var to = setTimeout(function () { replyModels(); }, 12000);
      refreshModels(st, function () { clearTimeout(to); replyModels(); });
      return;
    }
    return replyModels();
  }

  /* ---------------- 路由核心 ---------------- */
  if (method === 'POST' && (path === '/chat/completions' || path === '/completions' || path === '/messages')) {
    var reqObj = MH.reqJson($request.body);
    if (!reqObj) return oaiErr('请求体不是合法 JSON', 400, 'invalid_request_error');

    var want = reqObj.model || '';
    var outModel0 = want || '';

    var cands0 = MH.candidates(st, want);
    if (!cands0.length) {
      // 无任何可用通道：友好 200（绝不返回错误码给 App）
      var sN = MH.load();
      MH.recordUsage(sN, null, {}, { ms: 0, retries: 0, ok: false });
      MH.log(sN, '[gw] 无可用通道 → 友好提示(200)');
      MH.save(sN);
      return friendly('no_channel',
        '(ModelHub 本地网关) 当前没有可用通道：请在面板「提供商」页确认至少有一个 openai 兼容提供商已启用且 Key 有效。');
    }

    var autoRetry = st.cfg.autoRetry !== false;
    var baseMs = Math.max(300, parseInt(st.cfg.retryBaseMs) || 1500);
    var capMs = Math.max(2000, (parseFloat(st.cfg.retryMaxMin) || 10) * 60000);
    var t0 = MH.now();
    var attempts = 0;
    var tried = {};

    function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

    function friendly(mapped, text) {
      var payload = {
        id: 'mh-gw-' + Math.random().toString(36).slice(2, 10),
        object: 'chat.completion', created: Math.floor(MH.now() / 1000),
        model: outModel0 || 'modelhub',
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        'x_modelhub': { mapped: mapped }
      };
      if (reqObj.stream) sse(payload, outModel0 || 'modelhub'); else json(payload);
    }

    function giveUp(reason) {
      var s9 = MH.load();
      MH.recordUsage(s9, null, {}, { ms: MH.now() - t0, retries: attempts, ok: false });
      MH.log(s9, '[gw] 放弃：' + reason + '（自动重试 ' + attempts + ' 次，错误未返回 App）');
      MH.save(s9);
      friendly('retry_exhausted',
        '(ModelHub 本地网关) 上游持续失败，已自动重试 ' + attempts + ' 次（含自动换模型），全部错误已在网关层消化。' +
        '请稍等 1-2 分钟后直接重发消息即可自动续上，无需手动点重试。');
    }

    function scheduleNext() {
      var backoff = autoRetry ? Math.min(60000, baseMs * Math.pow(2, Math.min(6, attempts))) : 0;
      wait(backoff + Math.floor(Math.random() * 300)).then(run);
    }

    /* 上游请求：同一模型先在本账号，账号级失败（401/403/429）立刻换下一个账号
     * —— 即「多账号轮巡」，对上游模型名保持不变，客户端完全无感 */
    function fetchUp(p0, pick, outModel, t0) {
      var ks = MH.keysOf(p0);
      var skip = [];
      var settled = false;
      attempt();
      function attempt() {
        if (settled) return;
        var idx = MH.keyPick(p0, skip);
        if (idx < 0) { settled = true; return failPick('没有可用账号（Key）'); }
        skip.push(idx);
        var key = ks[idx];
        var up = buildUpstream(p0, pick, reqObj, pick.name);
        if (up.err) { settled = true; return failPick('请求体无效'); }
        var t1 = MH.now();
        $task.fetch({ url: up.url, method: 'POST', headers: MH.authHeaders(p0, idx), body: up.body })
          .then(function (r) {
            if (settled) return;
            var lat = MH.now() - t1;
            var st2 = MH.load();
            var m2 = findModel(st2, pick.id);
            if (r.statusCode < 200 || r.statusCode >= 300) {
              MH.keyFail(p0, idx, r.statusCode, MH.errText(r.statusCode, r.body));
              // 账号级错误 → 立刻换账号，同模型原样重发（模型名不变）
              if ((r.statusCode === 401 || r.statusCode === 403 || r.statusCode === 429) && skip.length < ks.length) {
                MH.log(st2, '[gw] ' + p0.name + ' 账号' + (idx + 1) + ' HTTP ' + r.statusCode + ' → 换账号重试（模型 ' + pick.name + ' 不变）');
                MH.save(st2);
                return attempt();
              }
              // 所有账号都不行 / 服务端本身挂了 → 记模型失败，走换模型 + 退避
              if (m2) MH.applyProbe(st2, m2, 'HTTP ' + r.statusCode, lat);
              m2.cooldown = MH.now() + Math.min(15000, baseMs * Math.pow(2, Math.min(3, Math.max(0, (m2.fails || 1) - 1))));
              tried[pick.id] = (tried[pick.id] || 0) + 1;
              MH.recordUsage(st2, pick.id, {}, { ms: MH.now() - t0, retries: Math.max(0, attempts - 1), ok: false,
                pid: p0.id, pname: p0.name, model: pick.name, slot: idx, status: r.statusCode, url: up.url, key: MH.mask(key) });
              MH.log(st2, '[gw] ' + p0.name + '/' + pick.name + ' HTTP ' + r.statusCode + '（账号 ' + (idx + 1) + '/' + ks.length + '）→ 自动重试');
              bump(st2, m2); MH.save(st2);
              settled = true;
              scheduleNext();
              return;
            }
            var payload = toOpenAI(p0, r.body, outModel, pick.name);
            if (!payload) {
              if (m2) MH.applyProbe(st2, m2, '上游返回无法解析', lat);
              tried[pick.id] = (tried[pick.id] || 0) + 1;
              MH.log(st2, '[gw] ' + p0.name + '/' + pick.name + ' 返回无法解析 → 自动重试');
              bump(st2, m2); MH.save(st2);
              settled = true;
              scheduleNext();
              return;
            }
            st2 = MH.load(); m2 = findModel(st2, pick.id);
            var usage = payload.usage || {};
            MH.recordUsage(st2, pick.id, usage, { ms: MH.now() - t0, retries: Math.max(0, attempts - 1), ok: true,
              pid: p0.id, pname: p0.name, model: pick.name, slot: idx, status: 200, url: up.url, key: MH.mask(key) });
            if (m2) { m2.ok = true; m2.err = ''; m2.fails = 0; m2.cooldown = 0; m2.lat = lat; m2.checkedAt = MH.now(); }
            MH.log(st2, '[gw] → ' + p0.name + '/' + pick.name + ' ' + lat + 'ms · ' + (usage.total_tokens || 0) + 'tk · 账号' + (idx + 1) +
              ((attempts - 1) > 0 ? ' · 自动重试 ' + (attempts - 1) + ' 次后成功' : ''));
            bump(st2, m2); MH.save(st2);
            settled = true;
            if (reqObj.stream) sse(payload, outModel); else json(payload);
          }, function (e) {
            if (settled) return;
            var st3 = MH.load();
            var m3 = findModel(st3, pick.id);
            var msg = (e && e.error) || '网络错误';
            MH.keyFail(p0, idx, 0, msg);
            if (m3) MH.applyProbe(st3, m3, msg, MH.now() - t1);
            tried[pick.id] = (tried[pick.id] || 0) + 1;
            MH.recordUsage(st3, pick.id, {}, { ms: MH.now() - t0, retries: Math.max(0, attempts - 1), ok: false,
              pid: p0.id, pname: p0.name, model: pick.name, slot: idx, status: 0, url: '', key: MH.mask(key) });
            MH.log(st3, '[gw] ' + p0.name + '/' + pick.name + ' 异常 ' + msg + ' → 自动重试');
            bump(st3, m3); MH.save(st3);
            settled = true;
            scheduleNext();
          });
      }
      function failPick(reason) {
        // 这个模型彻底不可用 → 记一笔，去试下一个模型
        var st4 = MH.load();
        MH.recordUsage(st4, pick.id, {}, { ms: MH.now() - t0, retries: Math.max(0, attempts - 1), ok: false,
          pid: p0.id, pname: p0.name, model: pick.name, slot: -1, status: 0, url: '', key: '' });
        MH.log(st4, '[gw] ' + p0.name + '/' + pick.name + ' ' + reason + ' → 自动重试');
        MH.save(st4);
        scheduleNext();
      }
    }

    function run() {
      if (MH.now() - t0 > capMs) { giveUp('达到最大等待时间'); return; }
      var s2 = MH.load();
      var cands = MH.candidates(s2, want);
      if (!cands.length) {
        // 全部通道在冷却 → 等到最早解冻再继续（仍然不返回错误）
        var minCool = 0, i;
        for (i = 0; i < s2.models.length; i++) {
          var mm = s2.models[i];
          if (mm.enabled && mm.cooldown && mm.cooldown > MH.now() && (!minCool || mm.cooldown < minCool)) minCool = mm.cooldown;
        }
        var wms = minCool ? Math.min(20000, Math.max(500, minCool - MH.now())) : 2000;
        if (!autoRetry || MH.now() - t0 + wms > capMs) { giveUp('所有通道冷却中'); return; }
        wait(wms).then(run);
        return;
      }
      var ranked = MH.rank(s2, cands);
      var pick = null;
      for (var j = 0; j < ranked.length; j++) if ((tried[ranked[j].id] || 0) < 3) { pick = ranked[j]; break; }
      if (!pick) pick = ranked[0];
      attempts++;
      var p0 = MH.pOf(s2, pick.pid);
      // overrideModel（默认开）：响应里一律显示真实模型名；客户端填的随便名不外泄
      var outModel = s2.cfg.overrideModel === false ? (want || MH.publicName(pick)) : MH.publicName(pick);
      fetchUp(p0, pick, outModel, t0);
    }

    run();
    return;
  }

  return oaiErr('Not found: ' + path, 404, 'invalid_request_path');

  /* ==================== 工具 ==================== */

  function findModel(s, id) {
    for (var i = 0; i < s.models.length; i++) if (s.models[i].id === id) return s.models[i];
    return null;
  }
  function bump(s, m) {
    if (!m) return;
    if (MH.now() - (s.t || 0) > 20000) { m.hits = (m.hits || 0) + 1; s.t = MH.now(); }
  }

  /* 把 OpenAI 风格请求体转换成目标提供商格式 */
  function buildUpstream(p, m, src, modelName) {
    var msgs = src.messages || [];
    if (src.prompt && !msgs.length) msgs = [{ role: 'user', content: src.prompt }];
    if (!msgs.length) return { err: 'messages 为空' };

    var maxTok = src.max_tokens || src.max_completion_tokens || 1024;
    var temp = (src.temperature === undefined) ? undefined : src.temperature;

    if (p.type === 'anthropic') {
      var sys = '';
      var am = [];
      for (var i = 0; i < msgs.length; i++) {
        var r = msgs[i].role;
        var c = flatten(msgs[i].content);
        if (r === 'system') { sys += (sys ? '\n' : '') + c; continue; }
        am.push({ role: r === 'assistant' ? 'assistant' : 'user', content: c });
      }
      var ab = { model: modelName, max_tokens: maxTok, messages: am };
      if (sys) ab.system = sys;
      if (temp !== undefined) ab.temperature = temp;
      return { url: MH.urlChat(p), body: JSON.stringify(ab) };
    }

    if (p.type === 'gemini') {
      var contents = [], gsys = '';
      for (var j = 0; j < msgs.length; j++) {
        var r2 = msgs[j].role;
        var c2 = flatten(msgs[j].content);
        if (r2 === 'system') { gsys += (gsys ? '\n' : '') + c2; continue; }
        contents.push({ role: r2 === 'assistant' ? 'model' : 'user', parts: [{ text: c2 }] });
      }
      var gb = { contents: contents, generationConfig: { maxOutputTokens: maxTok } };
      if (gsys) gb.systemInstruction = { parts: [{ text: gsys }] };
      if (temp !== undefined) gb.generationConfig.temperature = temp;
      return { url: MH.urlGemini(p, modelName), body: JSON.stringify(gb) };
    }

    // openai 兼容：原样透传，只换 model / 关流
    var ob = {};
    for (var k in src) ob[k] = src[k];
    ob.model = modelName;
    ob.stream = false;
    if (!ob.max_tokens && !ob.max_completion_tokens) ob.max_tokens = maxTok;
    delete ob.stream_options;
    return { url: MH.urlChat(p), body: JSON.stringify(ob) };
  }

  function flatten(c) {
    if (c === null || c === undefined) return '';
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      var s = '';
      for (var i = 0; i < c.length; i++) {
        var x = c[i];
        if (typeof x === 'string') s += x;
        else if (x && x.text) s += x.text;
        else if (x && x.type === 'image_url') s += '[image]';
      }
      return s;
    }
    if (c.text) return c.text;
    return String(c);
  }

  /* 上游响应 → OpenAI 格式 */
  function toOpenAI(p, body, outModel, realName) {
    var j;
    try { j = JSON.parse(body); } catch (e) { return null; }

    var text = MH.extractText(p, j);
    var usage = j.usage || {};

    var mapped = {
      provider: p.type === 'gemini' ? 'google' : (p.type === 'anthropic' ? 'anthropic' : 'openai'),
      client_id: 'modelhub',
      upstream: p.name
    };

    var outUsage = {
      prompt_tokens: usage.prompt_tokens || usage.input_tokens || 0,
      completion_tokens: usage.completion_tokens || usage.output_tokens || 0,
      total_tokens: usage.total_tokens ||
        ((usage.prompt_tokens || usage.input_tokens || 0) + (usage.completion_tokens || usage.output_tokens || 0))
    };

    if (p.type === 'openai') {
      // 原样返回，仅统一 model 字段
      if (j.model !== undefined) j.model = outModel;
      if (!j.usage) j.usage = outUsage;
      j['x_modelhub'] = mapped;
      return j;
    }

    var finish = 'stop';
    if (p.type === 'anthropic') {
      if (j.stop_reason === 'max_tokens') finish = 'length';
    } else if (p.type === 'gemini') {
      var fr = ((j.candidates || [])[0] || {}).finishReason;
      if (fr === 'MAX_TOKENS') finish = 'length';
      else if (fr === 'SAFETY') finish = 'content_filter';
    }

    var id = 'chatcmpl-mh-' + Math.random().toString(36).slice(2, 12);
    return {
      id: id,
      object: 'chat.completion',
      created: Math.floor(MH.now() / 1000),
      model: outModel,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: text },
        finish_reason: finish
      }],
      usage: outUsage,
      'x_modelhub': mapped
    };
  }

  /* 非流式结果 → 一次 SSE 输出（客户端仍按流式解析，不会报错） */
  function sse(payload, outModel) {
    var ch = (payload.choices || [{}])[0] || {};
    var msg = ch.message || {};
    var content = msg.content || '';
    var id = payload.id || ('chatcmpl-mh-' + Math.random().toString(36).slice(2, 12));
    var created = payload.created || Math.floor(MH.now() / 1000);

    function chunk(delta, finish) {
      return 'data: ' + JSON.stringify({
        id: id, object: 'chat.completion.chunk', created: created, model: outModel,
        choices: [{ index: 0, delta: delta, finish_reason: finish || null }]
      }) + '\n\n';
    }

    var body = chunk({ role: 'assistant', content: '' });
    // 分段发出，避免个别客户端对超长单块处理异常
    var STEP = 480;
    for (var i = 0; i < content.length; i += STEP) {
      body += chunk({ content: content.slice(i, i + STEP) });
    }
    body += chunk({}, ch.finish_reason || 'stop');
    body += 'data: [DONE]\n\n';

    reply({
      status: 'HTTP/1.1 200 OK',
      headers: H({ 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' }),
      body: body
    });
  }
}


MH_GW();
