/* ==========================================================================
 * ModelHub usage —— 用量日报（[task_local] 定时通知 + /mh/api/usage）
 * 本文件从线上构建产物还原而来（仓库曾缺失 src/usage.js）
 * ========================================================================== */

// ===== 用量日报 =====
/* ==========================================================================
 * ModelHub 用量报告 —— QX 定时任务（[task_local] 触发，$notify 推送）
 * 全窗口同源报告：每5小时 / 每日 / 每周 / 每月 / 总共（token + 调用次数）
 * 四个任务共用本脚本（5小时窗口 / 日报 00:05 / 周报 周一08:05 / 月报 1日08:05）
 * 报告内容 = 面板「用量」页同源数据；聚合永久保留，调用流水环形 500 条
 * ========================================================================== */
function MH_USAGE() {
  function done() { try { $done(); } catch (e) { } }

  var st = MH.load();
  var u = MH.usageStats(st);

  var title = 'ModelHub 用量 · 每5h ' + MH.fmtT(u.w5h.t) + ' tok · 今日 ' + MH.fmtT(u.today.t) + ' tok';
  var txt = MH.usageDaily(st);

  // 每 5 小时窗口明细（最近 8 个窗口）
  var L = txt.split('\n');
  var w5 = '最近 5 小时窗口（8 段）:';
  (u.by5h || []).slice(-8).forEach(function (x) {
    var d = new Date(x.b * 18000000);
    var hh = d.getUTCHours() + 8; // 本地 +8
    var label = 'H' + (hh % 24).toString().padStart ? ('0' + (hh % 24)).slice(-2) + ':00-:59' : '';
    w5 += '\n  第' + (x.b - (u.by5h[u.by5h.length - 1].b) + 1) + '窗(UTC ' + ('0' + (Math.floor(x.b * 5 % 24) ) ).slice(-2) + ':00起): ' + MH.fmtT(x.t) + ' tok / ' + x.n + ' 次';
  });
  L.push(w5);

  // 最近调用（环形流水里的最后 5 条）
  var rc = (u.recentCalls || []);
  if (rc.length) {
    var cs = '最近调用:';
    rc.slice(-5).forEach(function (c) {
      var d = new Date(c.t);
      var mm = ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) + ' ' +
               ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
      cs += '\n  ' + mm + ' ' + c.m + ' ' + MH.fmtT(c.tok) + ' tok' + (c.r ? ' · 自动重试' + c.r + '次' : '') + (c.ok ? ' ✓' : ' ✗');
    });
    L.push(cs);
  }

  try {
    $notify(title,
      '总 ' + MH.fmtT(u.total.t) + ' tok / ' + (u.total.n || 0) + ' 次 · 本周 ' + MH.fmtT(u.weekISO.t) + ' · 本月 ' + MH.fmtT(u.monthCal.t),
      L.join('\n'));
  } catch (e) { }
  done();
}
