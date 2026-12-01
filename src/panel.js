/* ==========================================================================
 * ModelHub panel —— Quantumult X [http_backend] 处理器
 * 路径前缀 /mh/   →   http://127.0.0.1:9999/mh/
 *   GET  /mh/            面板 UI
 *   GET  /mh/api/state   全量状态
 *   POST /mh/api/*       面板操作
 * ========================================================================== */

function MH_PANEL() {
  var answered = false;

  function reply(obj) {
    if (answered) return;
    answered = true;
    $done(obj);
  }
  function H(extra) {
    var h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'Close' };
    if (extra) for (var k in extra) h[k] = extra[k];
    return h;
  }
  function json(o) { reply({ status: 'HTTP/1.1 200 OK', headers: H(), body: JSON.stringify(o) }); }
  function html(s) {
    reply({
      status: 'HTTP/1.1 200 OK',
      headers: H({ 'Content-Type': 'text/html; charset=utf-8' }),
      body: s
    });
  }
  function fail(msg) { json({ ok: false, err: String(msg) }); }

  // 兜底：脚本引擎超时前主动返回，避免浏览器空白
  setTimeout(function () {
    if (!answered) reply({ status: 'HTTP/1.1 504 Gateway Timeout', headers: H(), body: JSON.stringify({ ok: false, err: '脚本超时' }) });
  }, 120000);

  function parseQS(qs) {
    var out = {};
    if (!qs) return out;
    var parts = String(qs).split('&');
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      var eq = parts[i].indexOf('=');
      var k = eq >= 0 ? parts[i].slice(0, eq) : parts[i];
      var v = eq >= 0 ? parts[i].slice(eq + 1) : '';
      try { k = decodeURIComponent(k); v = decodeURIComponent(v); } catch (e) { }
      out[k] = v;
    }
    return out;
  }

  var fullUrl = String($request.url || '');
  var uq = fullUrl.indexOf('?');
  var query = uq >= 0 ? fullUrl.slice(uq + 1) : '';

  var rawPath = String($request.path || '');
  var qi = rawPath.indexOf('?');
  var path = qi >= 0 ? rawPath.slice(0, qi) : rawPath;
  if (!path) {
    var se = fullUrl.indexOf('://');
    var sl = se >= 0 ? fullUrl.indexOf('/', se + 3) : -1;
    path = sl >= 0 ? fullUrl.slice(sl, uq >= 0 ? uq : undefined) : '/';
  }
  try { path = decodeURIComponent(path); } catch (e) { }

  // 去掉 /mh 前缀（/mh、/mh/、/mh/xxx 都兼容）
  var rel = path.replace(/^\/mh(?=\/|$)/, '');
  if (rel === '') rel = '/';

  if (rel === '/favicon.ico') {
    return reply({ status: 'HTTP/1.1 204 No Content', headers: H(), body: '' });
  }

  // 诊断：一眼看出 $prefs 能不能写、$request 里有什么
  if (rel === '/api/diag') {
    var probeVal = 'p' + MH.now();
    var wrote = false, got = null;
    try { wrote = !!$prefs.setValueForKey(probeVal, 'modelhub.diag'); } catch (e) { }
    try { got = $prefs.valueForKey('modelhub.diag'); } catch (e) { }
    var st0 = MH.load();
    return json({
      ok: true, v: MH_VER_,
      has: {
        prefs: typeof $prefs !== 'undefined',
        task: typeof $task !== 'undefined',
        notify: typeof $notify !== 'undefined',
        response: typeof $response !== 'undefined'
      },
      req: {
        url: fullUrl.slice(0, 140), path: path, method: $request.method,
        bodyType: typeof $request.body,
        bodyLen: String($request.body || '').length,
        headerKeys: Object.keys($request.headers || {}).slice(0, 14)
      },
      queryLen: query.length, queryKeys: Object.keys(parseQS(query)),
      prefsTest: { write: wrote, readBack: got === probeVal },
      store: { providers: (st0.providers || []).length, models: (st0.models || []).length },
      now: MH.now()
    });
  }

  if (rel === '/api/ping') {
    return json({ ok: true, pong: 1, name: 'ModelHub', v: MH_VER_, at: MH.now() });
  }

  // 非 API 路径一律返回面板，避免 404 让人误判
  if (rel.indexOf('/api/') !== 0) {
    return html(MH_HTML_);
  }

  var action = rel.slice(5);

  // 参数优先从 query 取（echo-response 下 body 不一定可用），再用 body 覆盖
  var params = parseQS(query);
  var bodyJson = null;
  try { bodyJson = MH.reqJson($request.body); } catch (e) { }
  if (bodyJson && typeof bodyJson === 'object') {
    for (var bk in bodyJson) params[bk] = bodyJson[bk];
  }

  function arr(v) {
    if (v === undefined || v === null) return [];
    if (Object.prototype.toString.call(v) === '[object Array]') return v;
    var t = String(v);
    if (!t) return [];
    return t.indexOf('|') >= 0 ? t.split('|') : t.split(',');
  }
  function bool(v) {
    if (typeof v === 'boolean') return v;
    return v === 'true' || v === '1' || v === 1;
  }

  var st = MH.load();

  /* ---------------- 读 ---------------- */
  if (action === 'state') {
    return json(MH.view(st));
  }

  if (action === 'requests') {
    return json({ ok: true, requests: (st.usage || {}).calls || [] });
  }

  // 「全部跟随上游」：重新拉所有账号的模型清单
  if (action === 'models.refresh' || action === 'follow.upstream') {
    var ps = st.providers.slice(0, 4);
    var ri = 0, addedT = 0, disabledT = 0, errs = [];
    (function rnext() {
      if (ri >= ps.length) {
        MH.log(st, '[follow] 全部刷新完成：新增 ' + addedT + ' · 下线停用 ' + disabledT +
          (errs.length ? ' · 失败 ' + errs.length : ''));
        MH.save(st);
        return json({ ok: !errs.length || addedT + disabledT >= 0, added: addedT, disabled: disabledT, errs: errs });
      }
      var pp = ps[ri++];
      if (!MH.keysOf(pp).length) { errs.push(pp.name + ': 没有 Key'); return rnext(); }
      MH.discover(pp, function (err, list) {
        var s2 = MH.load();
        var p2 = MH.pOf(s2, pp.id);
        if (p2) { p2.lastSync = MH.now(); p2.ok = !err; p2.lastErr = err || ''; }
        if (!err && list && list.length) {
          var r2 = MH.syncModels(s2, pp.id, list, true);
          addedT += r2.added; disabledT += r2.disabled;
          MH.log(s2, '[follow] ' + p2.name + ' 上游 ' + list.length + ' 个 → 新增 ' + r2.added + ' · 下线 ' + r2.disabled);
        } else if (err) {
          errs.push(pp.name + ': ' + err);
          MH.log(s2, '[follow] ' + pp.name + ' 同步失败: ' + err);
        }
        MH.save(s2);
        rnext();
      });
    })();
    return;
  }

  if (action === 'log.clear') {
    st.logs = [];
    MH.save(st);
    return json({ ok: true });
  }

  if (action === 'usage') {
    var calls = ((st.usage || {}).calls || []).slice(-200);
    return json({ ok: true, u: MH.usageStats(st), calls: calls, copy: MH.usageCopy(st) });
  }

  if (action === 'usage.reset') {
    st.usage = { days: {}, models: {}, total: { p: 0, c: 0, t: 0, n: 0 } };
    MH.log(st, '[usage] 用量统计已清零');
    MH.save(st);
    return json({ ok: true });
  }

  /* ---------------- 提供商 ---------------- */
  if (action === 'provider.add') {
    var base = MH.trimBase(params.base)
      .replace(/\/(chat\/completions|completions|models|messages)$/i, '')
      .replace(/\/+$/, '');
    var key = String(params.key || '').trim();
    if (!base || !key) return fail('Base URL 和 Key 都不能为空');
    if (!/^https?:\/\//.test(base)) return fail('Base URL 需要以 http:// 或 https:// 开头');

    var p = {
      id: MH.uid('p_'),
      name: String(params.name || '').trim() || base.replace(/^https?:\/\//, '').split('/')[0],
      type: params.type || 'openai',
      base: base, key: key,
      ok: null, lastErr: '', lastSync: 0, added: MH.now()
    };
    st.providers.push(p);
    MH.log(st, '[provider] 添加 ' + p.name + ' (' + p.base + ')');
    var saved = MH.save(st);
    if (!saved) return fail('写入失败：$prefs 不可用（面板无法保存配置）');
    // 立即返回，模型列表由前端再调 provider.sync 拉取
    return json({ ok: true, pid: p.id, saved: true });
  }

  if (action === 'provider.sync') {
    var p3 = MH.pOf(st, params.id);
    if (!p3) return fail('提供商不存在');
    return MH.discover(p3, function (err, list) {
      var st2 = MH.load();
      var p4 = MH.pOf(st2, params.id);
      if (p4) { p4.ok = !err; p4.lastErr = err || ''; p4.lastSync = MH.now(); }
      if (err) {
        MH.log(st2, '[provider] ' + params.id + ' 同步失败: ' + err);
        MH.save(st2);
        return json({ ok: false, err: err });
      }
      // 跟随上游：新模型自动启用，上游下线的自动停用
      var r = MH.syncModels(st2, params.id, list, true);
      MH.log(st2, '[provider] ' + p4.name + ' 上游 ' + list.length + ' 个（+' + r.added + ' / -' + r.disabled + '）');
      MH.save(st2);
      var have = [];
      for (var i = 0; i < st2.models.length; i++) if (st2.models[i].pid === params.id) have.push(st2.models[i].name);
      json({ ok: true, discovered: list, models: have, added: r.added, disabled: r.disabled });
    });
  }

  // 改一个提供商的账号密钥集合（逗号分隔）；reset=1 恢复内置 Agnes 三账号
  if (action === 'provider.keys') {
    var pk = MH.pOf(st, params.id);
    if (!pk) return fail('提供商不存在');
    if (bool(params.reset)) {
      pk.keys = MH.KEY_AGNES_LIST ? MH.KEY_AGNES_LIST.slice() : (pk.keys || []);
      pk.key = pk.keys[0] || pk.key;
      pk.keySetVer = 3;
    } else {
      var raw = String(params.keys || '');
      var nk = raw.split(/[,，\s]+/).map(function (x) { return String(x || '').trim(); })
        .filter(function (x, i2, a2) { return x && a2.indexOf(x) === i2; });
      if (!nk.length) return fail('Key 不能为空');
      pk.keys = nk;
      pk.key = nk[0];
      pk.keyStates = [];
      pk.rr = 0;
    }
    MH.keyStates(pk);
    MH.log(st, '[provider] ' + pk.name + ' 账号数 → ' + MH.keysOf(pk).length);
    MH.save(st);
    var s2k = MH.load();
    var p2k = MH.pOf(s2k, pk.id);
    return MH.discover(p2k, function (err, list) {
      var s3k = MH.load();
      var p3k = MH.pOf(s3k, pk.id);
      if (p3k) { p3k.lastSync = MH.now(); p3k.ok = !err; p3k.lastErr = err || ''; }
      if (!err && list && list.length) {
        MH.syncModels(s3k, pk.id, list, true);
        MH.save(s3k);
        return json({ ok: true, keyCount: MH.keysOf(p3k).length, discovered: list.length });
      }
      MH.save(s3k);
      return json({ ok: true, keyCount: MH.keysOf(p3k).length, err: err || '' });
    });
  }

  if (action === 'provider.del') {
    var pid = params.id;
    st.providers = st.providers.filter(function (x) { return x.id !== pid; });
    var before = st.models.length;
    st.models = st.models.filter(function (m) { return m.pid !== pid; });
    MH.log(st, '[provider] 删除 ' + pid + '，连带移除 ' + (before - st.models.length) + ' 个模型');
    MH.save(st);
    return json({ ok: true });
  }

  /* ---------------- 模型 ---------------- */
  if (action === 'model.add') {
    var pid2 = params.pid, names = arr(params.names);
    var pr = MH.pOf(st, pid2);
    if (!pr) return fail('提供商不存在');
    var added = 0;
    for (var i = 0; i < names.length; i++) {
      var nm = String(names[i]).trim();
      if (!nm) continue;
      var id = pid2 + '::' + nm;
      var dup = false;
      for (var k = 0; k < st.models.length; k++) if (st.models[k].id === id) { dup = true; break; }
      if (dup) continue;
      st.models.push({
        id: id, pid: pid2, name: nm, alias: '', enabled: true,
        ok: null, lat: 0, checkedAt: 0, err: '', cooldown: 0,
        hits: 0, fails: 0, w: 1, p: 0, added: MH.now()
      });
      added++;
    }
    MH.log(st, '[model] 从 ' + pr.name + ' 添加 ' + added + ' 个模型');
    MH.save(st);
    return json({ ok: true, added: added });
  }

  if (action === 'model.patch') {
    var ids = arr(params.ids); if (!ids.length && params.id) ids = [params.id];
    var n = 0;
    for (var i = 0; i < st.models.length; i++) {
      var m = st.models[i];
      if (ids.length && ids.indexOf(m.id) < 0) continue;
      if (params.enabled !== undefined) m.enabled = bool(params.enabled);
      if (params.alias !== undefined) m.alias = String(params.alias || '').trim();
      if (params.w !== undefined) m.w = Math.max(1, parseInt(params.w) || 1);
      if (params.p !== undefined) m.p = parseInt(params.p) || 0;
      if (bool(params.reset)) { m.ok = null; m.err = ''; m.fails = 0; m.cooldown = 0; m.lat = 0; m.checkedAt = 0; }
      n++;
    }
    MH.save(st);
    return json({ ok: true, n: n });
  }

  if (action === 'model.del') {
    var ids2 = arr(params.ids); if (!ids2.length && params.id) ids2 = [params.id];
    var b4 = st.models.length;
    st.models = st.models.filter(function (m) { return ids2.indexOf(m.id) < 0; });
    MH.log(st, '[model] 删除 ' + (b4 - st.models.length) + ' 个模型');
    MH.save(st);
    return json({ ok: true });
  }

  /* ---------------- 配置 ---------------- */
  if (action === 'cfg.set') {
    var allow = ['strategy', 'staleMin', 'checkMin', 'gwToken', 'timeoutMs', 'overrideModel', 'slidingCheck', 'checkMode', 'autoRetry', 'retryMaxMin', 'retryBaseMs', 'followUpstream'];
    for (var i = 0; i < allow.length; i++) {
      var k = allow[i];
      if (params[k] !== undefined) st.cfg[k] = params[k];
    }
    st.cfg.overrideModel = bool(st.cfg.overrideModel);
    st.cfg.slidingCheck = bool(st.cfg.slidingCheck);
    st.cfg.autoRetry = bool(st.cfg.autoRetry);
    st.cfg.followUpstream = bool(st.cfg.followUpstream);
    st.cfg.retryMaxMin = Math.max(1, Math.min(60, parseFloat(st.cfg.retryMaxMin) || 10));
    st.cfg.retryBaseMs = Math.max(300, parseInt(st.cfg.retryBaseMs) || 1500);
    st.cfg.staleMin = Math.max(1, parseInt(st.cfg.staleMin) || 5);
    st.cfg.checkMin = Math.max(1, parseInt(st.cfg.checkMin) || 10);
    st.cfg.timeoutMs = Math.max(5000, parseInt(st.cfg.timeoutMs) || 60000);
    MH.log(st, '[cfg] 策略=' + st.cfg.strategy + ' 保鲜=' + st.cfg.staleMin + 'm 轮询=' + st.cfg.checkMin + 'm');
    MH.save(st);
    return json({ ok: true });
  }

  /* ---------------- 探测 ---------------- */
  if (action === 'check') {
    var only = arr(params.ids); if (!only.length) only = null;
    var list = [];
    for (var i = 0; i < st.models.length; i++) {
      var m = st.models[i];
      if (!m.enabled) continue;
      if (only && only.indexOf(m.id) < 0) continue;
      if (MH.pOf(st, m.pid)) list.push({ id: m.id, pid: m.pid, name: m.name });
    }
    if (!list.length) return json({ ok: true, healthy: 0, total: 0, warn: '没有已启用的模型' });

    var results = {};
    var idx = 0, running = 0, doneN = 0, LIMIT = 5;
    var mode = st.cfg.checkMode || 'ping';

    function next() {
      if (doneN >= list.length) {
        // 合并结果
        var st2 = MH.load();
        for (var j = 0; j < st2.models.length; j++) {
          var mm = st2.models[j];
          var r = results[mm.id];
          if (!r) continue;
          MH.applyProbe(st2, mm, r.err, r.lat);
        }
        var s2 = MH.stats(st2);
        var bad = [];
        for (var key in results) if (results[key].err) bad.push(key.split('::')[1] || key);
        MH.log(st2, '[check] ' + list.length + ' 个模型检测完成，' + s2.healthy + ' 可用' +
          (bad.length ? '，失败: ' + bad.slice(0, 4).join(', ') : ''));
        MH.save(st2);
        return json({ ok: true, healthy: s2.healthy, total: list.length, bad: bad });
      }
      if (running >= LIMIT || idx >= list.length) return;
      var task = list[idx++]; running++;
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
    return next();
  }

  return fail('未知操作 ' + action);
}
