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
