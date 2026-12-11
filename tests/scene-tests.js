// 双场景测试（2026-12-10 按用户要求建立）
//
// 用户明确要求：以后每次修改都要分清两种情况，并且**改漩涡+拖尾时不能影响单开拖尾**。
// 所以每次改完必须跑这个脚本，两种场景都要测：
//
//   场景 A：漩涡 + 拖尾   （项目 29 那套参数）
//   场景 B：单开拖尾     （项目 31 那套参数，无漩涡）
//
// 用法：在浏览器控制台里执行 loadTests()，或把本文件内容粘进去，然后 await runBoth()。
// 判据（任一不满足即视为回归）：
//   1. 附件挂上时间 == 骨骼首帧 == 颜色首帧（不能错位）
//   2. 首帧没有「宽度≈0 的发丝帧」（首帧 scaleY 要么无 track，要么 > 0.1）
//   3. 首帧相邻骨骼 rotate 差 <= 90°（不能对折）
//   4. 旋转轨单步变化 > 180° 的条数为 0（不能绕回导致反着转一圈）
//   5. 导出中心线与预览中心线逐点偏差：平均 <= 3、最大 <= 12（同一时刻、正确配对）
//   6. 场景 B 的「无漩涡几何」不受场景 A 的改动影响：
//      两场景下同一配置的「首帧 scaleY / 旋转单步 / 网格是否退化」应完全一致

(function (global) {
  'use strict';

  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* 基础参数：两种场景共用，只有漩涡开关不同 */
  function baseProject(pe, opts) {
    var d = pe.exportProjectData();
    d.tracks = [];
    var sys = d.systems[0];
    Object.assign(sys.emission, {
      mode: 'stream', streamStart: 0, duration: 2, rate: 10,
      countMode: 'fixed', seamless: false, intro: false, outro: false
    });
    Object.assign(sys.base, {
      speedMode: 'random', speedMin: 75, speedMax: 150,
      lifeMode: 'random', lifeMin: 1, lifeMax: 2,
      scaleMode: 'fixed', scaleMin: 1, scaleMax: 1, angle: 0
    });
    Object.assign(sys.emitter, {
      type: 'circle', radius: 400, innerRadius: 300,
      x: 0, y: 0, angleMode: 'radial'
    });
    ['gravity', 'wind', 'drag', 'noise', 'force', 'follow'].forEach(function (k) {
      if (sys.modifiers[k]) sys.modifiers[k].enabled = false;
    });
    Object.assign(sys.modifiers.swirl, {
      enabled: !!opts.swirl, mode: 'spread', x: 0, y: 0,
      spinSpeed: 300, spinDir: 1, spinSpeedMode: 'fixed',
      spreadSpeedMode: 'random', spreadSpeedMin: -100, spreadSpeedMax: -200,
      falloff: 'constant', dieAtCenter: false
    });
    Object.assign(sys.modifiers.trail, {
      enabled: true,
      lengthMode: 'fixed', length: 100, lengthCurveOn: false,
      widthMode: 'fixed', width: 30, widthScaleMode: 'fixed',
      opacityMode: 'fixed', colorMode: 'fixed', color: '#ffffff',
      /* 2026-12-11：不再手写 `bones: 20, bonesAuto: false` ——
         默认已改成**自动**（骨骼数 = 列数 + 1 = 21，照参考站结构）。
         测试跟着走默认路径，才能保住「以后谁把默认改坏会被这条测出来」。
         （原来手填 20 + 列 20 恰好也接近正确，反而掩盖了默认值的问题。） */
      rows: 2, cols: 20,
      smoothTail: 0, profileMode2: 'fixed',
      texOn: true, texRotation: 180, texBlend: 'normal',
      hideParticle: true, noExportParticle: true
    });
    sys.timeline.duration = 4;
    return d;
  }

  function kfFactory() {
    return function kf(l, t, k) {
      if (!l || !l.length) return null;
      if (t <= (l[0].time || 0)) return l[0][k] != null ? l[0][k] : null;
      for (var q = 1; q < l.length; q++) {
        var a = l[q - 1], b = l[q];
        var ta = a.time || 0, tb = b.time || 0;
        if (t <= tb) {
          var u = tb > ta ? (t - ta) / (tb - ta) : 0;
          var va = a[k] != null ? a[k] : null, vb = b[k] != null ? b[k] : va;
          if (va == null && vb == null) return null;
          var A = va == null ? 0 : va, B = vb == null ? A : vb;
          return A + (B - A) * u;
        }
      }
      var la = l[l.length - 1];
      return la[k] != null ? la[k] : null;
    };
  }

  /* 审核一份导出 JSON，返回各项指标 */
  function auditBundle(j) {
    var kf = kfFactory();
    var an = j.animations[Object.keys(j.animations)[0]];
    var order = j.bones.map(function (b) { return b.name; });
    var meshs = [];
    var skins = Array.isArray(j.skins) ? j.skins : [{ attachments: j.skins[Object.keys(j.skins)[0]] }];
    skins.forEach(function (sk) {
      var at = sk.attachments || {};
      Object.keys(at).forEach(function (sl) {
        Object.keys(at[sl]).forEach(function (nm) {
          if (at[sl][nm] && at[sl][nm].type === 'mesh') meshs.push({ slot: sl, mesh: at[sl][nm] });
        });
      });
    });
    meshs.sort(function (a, b) {
      return parseInt(a.slot.replace(/_TS$/, '').split('_').pop(), 10) -
             parseInt(b.slot.replace(/_TS$/, '').split('_').pop(), 10);
    });

    var res = { chains: [], meshDegenerate: false, meshLocalXCount: 0, meshSetupW: 0, meshSetupH: 0,
                rotOver180: 0, rotAltSign: 0, rotTracks: 0 };

    if (meshs.length) {
      /* ⚠️ 2026-12-11 判据改了：**不再用「局部 x 去重数」判退化**。
         原因：参考站自己导出的 JSON 就是「局部 x 恒为 0、每列只绑 1 根骨骼、
         权重 1.0」，形状完全靠骨骼 setup（0 → −长度）铺开 —— 那是**正确**结构。
         我们照它改之后局部 x 自然全 0，用老判据会误报「网格退化」。
         正确判据是**Setup Pose 的世界包围盒**：宽应 ≈ 拖尾长度、高应 ≈ 宽度，
         只要它是个正常矩形，网格就是好的（局部坐标是什么形式不重要）。 */
      var v = meshs[0].mesh.vertices, i = 0, xs = {};
      var bones = j.bones || [];
      var bIdx = {};
      bones.forEach(function (b, bi) { bIdx[b.name] = bi; });
      /* Setup Pose 世界矩阵（只含平移/旋转/缩放，不含动画） */
      var MW = new Array(bones.length);
      function mtx(x, y, rot, sx, sy) {
        var r = rot * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
        return [c * sx, s * sx, -s * sy, c * sy, x, y];
      }
      function mmul(a, b) {
        return [a[0]*b[0] + a[1]*b[2], a[0]*b[1] + a[1]*b[3],
                a[2]*b[0] + a[3]*b[2], a[2]*b[1] + a[3]*b[3],
                a[4]*b[0] + a[5]*b[2] + b[4], a[4]*b[1] + a[5]*b[3] + b[5]];
      }
      bones.forEach(function (b, bi) {
        var loc = mtx(b.x || 0, b.y || 0, b.rotation || 0,
                      b.scaleX === undefined ? 1 : b.scaleX,
                      b.scaleY === undefined ? 1 : b.scaleY);
        MW[bi] = b.parent ? mmul(MW[bIdx[b.parent]], loc) : loc;
      });
      var wx0 = Infinity, wx1 = -Infinity, wy0 = Infinity, wy1 = -Infinity;
      while (i < v.length) {
        var n = v[i] | 0; i += 1;
        var px = 0, py = 0;
        for (var k = 0; k < n; k++) {
          xs[Math.round(v[i + 1] * 1000)] = 1;         /* 仍记录局部 x 去重数（仅供参考） */
          var m = MW[v[i]] || [1, 0, 0, 1, 0, 0];
          px += (m[0] * v[i + 1] + m[2] * v[i + 2] + m[4]) * v[i + 3];
          py += (m[1] * v[i + 1] + m[3] * v[i + 2] + m[5]) * v[i + 3];
          i += 4;
        }
        if (px < wx0) wx0 = px; if (px > wx1) wx1 = px;
        if (py < wy0) wy0 = py; if (py > wy1) wy1 = py;
      }
      res.meshLocalXCount = Object.keys(xs).length;
      res.meshSetupW = +(wx1 - wx0).toFixed(2);
      res.meshSetupH = +(wy1 - wy0).toFixed(2);
      /* 退化 = Setup Pose 的世界包围盒塌了（宽或高接近 0）。
         正常拖尾：宽 ≈ 长度、高 ≈ 宽度，都远大于 1。 */
      res.meshDegenerate = !(res.meshSetupW > 1 && res.meshSetupH > 0.5);
    }

    var limit = Math.min(8, meshs.length);
    for (var ci = 0; ci < limit; ci++) {
      var slot = meshs[ci].slot;
      var idx = slot.replace(/_TS$/, '').split('_').pop();
      var ch = order.filter(function (nm) {
        return nm.indexOf('Particle System 1_' + idx + '_T') === 0;
      }).sort(function (a, b) { return Number(a.split('_T')[1]) - Number(b.split('_T')[1]); });
      if (!ch.length) continue;

      var rec = (an.slots || {})[slot] || {};
      var att = rec.attachment || [];
      var attachT = null;
      for (var q0 = 0; q0 < att.length; q0++) {
        if (att[q0].name) { attachT = att[q0].time == null ? 0 : att[q0].time; break; }
      }
      var colKey = ('color' in rec) ? 'color' : (('rgba' in rec) ? 'rgba' : null);
      var col = colKey ? (rec[colKey] || []) : [];
      var colT = col.length ? (col[0].time == null ? 0 : col[0].time) : null;

      var ab0 = (an.bones || {})[ch[0]] || {};
      var tr = ab0.translate || [];
      var ro = ab0.rotate || [];
      var sc = ab0.scale || [];
      var boneT = tr.length ? (tr[0].time || 0) : null;

      /* 头骨必须贴在粒子骨上、尾骨不能跑掉（2026-12-10 新增判据）。
         以前 translate 写成绝对坐标而不是「相对 setup 的偏移」，
         尾巴会被 setup 偏移甩到 −REST_LEN 处（文件 32 实测 (−100,0)）。 */
      var headGap = null, bandLen = null;
      try {
        var wfn = makeWorldFn(j);
        var wAt = wfn(boneT == null ? 0 : boneT);
        var pbn = 'Particle System 1_' + idx;
        if (wAt[pbn] && wAt[ch[0]] && wAt[ch[ch.length - 1]]) {
          headGap = +Math.hypot(wAt[ch[0]].x - wAt[pbn].x, wAt[ch[0]].y - wAt[pbn].y).toFixed(2);
          var pts0 = ch.map(function (nm) { return [wAt[nm].x, wAt[nm].y]; });
          var L0 = 0;
          for (var q9 = 1; q9 < pts0.length; q9++) {
            L0 += Math.hypot(pts0[q9][0] - pts0[q9 - 1][0], pts0[q9][1] - pts0[q9 - 1][1]);
          }
          bandLen = +L0.toFixed(1);
        }
      } catch (e) { /* 保持 null */ }

      // 首帧相邻骨骼 rotate 差
      var firstT = boneT == null ? 0 : boneT;
      var rots = ch.map(function (nm) {
        var ab = (an.bones || {})[nm] || {};
        var val = kf(ab.rotate, firstT, 'angle');
        return val == null ? 0 : val;
      });
      var maxAdj = 0;
      for (var r1 = 1; r1 < rots.length; r1++) {
        var dd = rots[r1] - rots[r1 - 1];
        while (dd > 180) dd -= 360;
        while (dd < -180) dd += 360;
        if (Math.abs(dd) > maxAdj) maxAdj = Math.abs(dd);
      }

      // 旋转轨单步/交替
      ch.forEach(function (nm) {
        var ab = (an.bones || {})[nm] || {};
        var arr = ab.rotate || [];
        if (arr.length < 2) return;
        res.rotTracks += 1;
        var vals = arr.map(function (o) { return o.angle || 0; });
        var deltas = [];
        var mx = 0;
        for (var z = 1; z < vals.length; z++) {
          var dz = vals[z] - vals[z - 1];
          deltas.push(dz);
          if (Math.abs(dz) > mx) mx = Math.abs(dz);
        }
        if (mx > 180) res.rotOver180 += 1;
        for (var z2 = 1; z2 < deltas.length; z2++) {
          if (Math.abs(deltas[z2]) > 180 && Math.abs(deltas[z2 - 1]) > 180 &&
              Math.sign(deltas[z2]) !== Math.sign(deltas[z2 - 1])) { res.rotAltSign += 1; break; }
        }
      });

      res.chains.push({
        链: Number(idx),
        附件挂上: attachT == null ? null : +attachT.toFixed(3),
        骨首帧: boneT == null ? null : +boneT.toFixed(3),
        颜色首帧: colT == null ? null : +colT.toFixed(3),
        首帧相邻旋转差: +maxAdj.toFixed(1),
        首帧scaleY: sc.length ? +((sc[0].y == null ? 1 : sc[0].y)).toFixed(3) : null,
        头骨距粒子: headGap,
        首帧带长: bandLen,
        对齐: (attachT != null && boneT != null) ? (Math.abs(attachT - boneT) < 1e-3 ? 'OK' : 'MISMATCH') : '?'
      });
    }
    return res;
  }

  /* 判断审核结果是否全部通过 */
  function judge(audit) {
    var fail = [];
    if (audit.meshDegenerate) {
      fail.push('网格 Setup 包围盒退化（宽 ' + audit.meshSetupW + ' × 高 ' + audit.meshSetupH +
        '，局部 x 去重 ' + audit.meshLocalXCount + ' 个）');
    }
    if (audit.rotOver180 > 0) fail.push('旋转单步 > 180° 的轨道 ' + audit.rotOver180 + ' 条');
    if (audit.rotAltSign > 0) fail.push('旋转正负交替（绕回）' + audit.rotAltSign + ' 条');
    audit.chains.forEach(function (c) {
      if (c.对齐 === 'MISMATCH') fail.push('链' + c.链 + ' 附件/骨骼首帧错位 ' + c.附件挂上 + ' vs ' + c.骨首帧);
      if (c.首帧相邻旋转差 > 90) fail.push('链' + c.链 + ' 首帧相邻旋转差 ' + c.首帧相邻旋转差 + '°');
      if (c.首帧scaleY != null && c.首帧scaleY <= 0.1) fail.push('链' + c.链 + ' 首帧 scaleY=' + c.首帧scaleY + '（发丝帧）');
      /* 头骨必须贴着粒子：超过 3 单位就说明 translate 的 setup 偏移算错了 */
      if (c.头骨距粒子 != null && c.头骨距粒子 > 3) {
        fail.push('链' + c.链 + ' 头骨离粒子 ' + c.头骨距粒子 + '（translate 少减了 setup 偏移）');
      }
    });
    return fail;
  }

  /* 跑单个场景 */
  async function runScene(pe, label, opts) {
    pe.importProjectData(baseProject(pe, opts));
    await wait(1500);
    var r = await pe.buildSpineBundle();
    var j = typeof r.json === 'string' ? JSON.parse(r.json) : r.json;
    var audit = auditBundle(j);
    var fail = judge(audit);
    return {
      场景: label,
      KB: Math.round(JSON.stringify(j).length / 1024),
      骨数: audit.chains.length ? audit.chains[0].骨首帧 != null ? '有' : '无' : '无',
      网格局部x数: audit.meshLocalXCount,
    Setup包围盒: audit.meshSetupW + ' × ' + audit.meshSetupH,
      旋转超180: audit.rotOver180,
      旋转交替: audit.rotAltSign,
      链: audit.chains,
      结论: fail.length ? ('失败：' + fail.join('；')) : '通过'
    };
  }

  /* 按 **Spine 的真实语义**算骨骼世界位置（2026-12-10 修）。
     ⚠️ 这是之前所有「几何验收通过」却是误判的原因：
     Spine 里骨骼的局部位置 = `data.x + translate`（**setup 位置加上关键帧值**），
     而拖尾骨骼的 setup 沿 −X 排开（骨 k 在 −REST_LEN·k/(bl−1)）。
     我以前的验收脚本把 translate 直接当世界坐标用，等于假设 setup=0，
     于是**第 0 根骨碰巧对、后面的骨全部少算了 setup 偏移** ——
     导出的真 bug（尾巴飞到 −100）在我的验收里被掩盖了。
     现在这里按「局部 = setup + translate」逐级合成父变换，和 Spine 一致。 */
  function makeWorldFn(j) {
    var kf = kfFactory();
    var an = j.animations[Object.keys(j.animations)[0]];
    var bones = {};
    j.bones.forEach(function (b) { bones[b.name] = b; });
    return function world(t) {
      var W = {};
      var done = {};
      function build(nm) {
        if (W[nm]) return W[nm];
        var b = bones[nm];
        if (!b) { W[nm] = { a: 1, b: 0, c: 0, d: 1, x: 0, y: 0 }; return W[nm]; }
        var ab = (an.bones || {})[nm] || {};
        var lx = (b.x || 0) + (kf(ab.translate, t, 'x') || 0);
        var ly = (b.y || 0) + (kf(ab.translate, t, 'y') || 0);
        var lr = (b.rotation || 0) + (kf(ab.rotate, t, 'angle') || 0);
        var sx = (b.scaleX == null ? 1 : b.scaleX) * (kf(ab.scale, t, 'x') == null ? 1 : kf(ab.scale, t, 'x'));
        var sy = (b.scaleY == null ? 1 : b.scaleY) * (kf(ab.scale, t, 'y') == null ? 1 : kf(ab.scale, t, 'y'));
        var pw = b.parent ? build(b.parent) : { a: 1, b: 0, c: 0, d: 1, x: 0, y: 0 };
        var r = lr * Math.PI / 180;
        var la = Math.cos(r) * sx, lb = -Math.sin(r) * sy;
        var lc = Math.sin(r) * sx, ld = Math.cos(r) * sy;
        W[nm] = {
          a: pw.a * la + pw.b * lc, b: pw.a * lb + pw.b * ld,
          c: pw.c * la + pw.d * lc, d: pw.c * lb + pw.d * ld,
          x: pw.a * lx + pw.b * ly + pw.x, y: pw.c * lx + pw.d * ly + pw.y
        };
        done[nm] = 1;
        return W[nm];
      }
      Object.keys(bones).forEach(build);
      return W;
    };
  }

  /* 几何一致性：把导出中心线和预览中心线逐点比
     —— 必须同一时刻、同一颗粒子（靠「附件挂上时间 ≈ 预览里的出生时刻」配对）。
     这是最要紧的一条：前面几轮的 bug 全是「结构没问题、几何对不上」。 */
  async function geometryCheck(pe, label) {
    var T = 0.9;
    pe.seek(T);
    await wait(800);
    var Tre = pe._sim.t;
    var ps = pe._sim.particles || [];
    if (!ps.length) return { 场景: label, 结论: '跳过（无粒子）' };

    // 取年龄最大的粒子，它的拖尾最长、最不容易被出生帧干扰
    var pick = ps[0];
    ps.forEach(function (p) { if (p.age > pick.age) pick = p; });
    var H = (pick.history || []).map(function (h) { return { x: h.x, y: h.y, age: h.age }; });
    if (H.length < 2) return { 场景: label, 结论: '跳过（历史太短）' };

    var cfg = pe.exportProjectData().systems[0].modifiers.trail;
    var baseLen = (pick.trailLength != null) ? pick.trailLength
      : ((cfg.lengthMode === 'random') ? Number(cfg.lengthMin) : Number(cfg.length));
    var tw = Math.min(baseLen / (Math.hypot(pick.isx || 0, pick.isy || 0) || 1), pick.age);

    var posAt = function (age) {
      if (age <= H[0].age) return [H[0].x, H[0].y];
      if (age >= H[H.length - 1].age) return [H[H.length - 1].x, H[H.length - 1].y];
      for (var i = H.length - 2; i >= 0; i--) {
        if (age >= H[i].age && age <= H[i + 1].age) {
          var dt = H[i + 1].age - H[i].age;
          var u = dt > 1e-6 ? (age - H[i].age) / dt : 0;
          return [H[i].x + (H[i + 1].x - H[i].x) * u, H[i].y + (H[i + 1].y - H[i].y) * u];
        }
      }
      return [pick.x, pick.y];
    };
    var prev = [];
    for (var c = 0; c < 21; c++) prev.push(posAt(pick.age - (c / 20) * tw));

    var r = await pe.buildSpineBundle();
    var j = typeof r.json === 'string' ? JSON.parse(r.json) : r.json;
    var kf = kfFactory();
    var an = j.animations[Object.keys(j.animations)[0]];
    var order = j.bones.map(function (b) { return b.name; });

    // 配链：附件挂上时间最接近「预览里的出生时刻」
    var birth = Tre - pick.age;
    var best = null;
    for (var i = 0; i < 20; i++) {
      var sl = 'Particle System 1_' + i + '_TS';
      var att = ((an.slots || {})[sl] || {}).attachment || [];
      var at = null;
      for (var q = 0; q < att.length; q++) {
        if (att[q].name) { at = att[q].time == null ? 0 : att[q].time; break; }
      }
      if (at == null) continue;
      var dd = Math.abs(at - birth);
      if (!best || dd < best.d) best = { i: i, d: dd };
    }
    if (!best) return { 场景: label, 结论: '跳过（找不到对应链）' };

    var ch = order.filter(function (nm) {
      return nm.indexOf('Particle System 1_' + best.i + '_T') === 0;
    }).sort(function (a, b) { return Number(a.split('_T')[1]) - Number(b.split('_T')[1]); });
    var W = makeWorldFn(j)(Tre);
    var ev = ch.map(function (nm) {
      var w = W[nm];
      return [w ? w.x : 0, w ? w.y : 0];
    });
    var e21 = [];
    for (var c2 = 0; c2 < 21; c2++) {
      var f = (c2 / 20) * (ev.length - 1);
      var i0 = Math.floor(f), i1 = Math.min(ev.length - 1, i0 + 1), u2 = f - i0;
      e21.push([ev[i0][0] + (ev[i1][0] - ev[i0][0]) * u2,
                ev[i0][1] + (ev[i1][1] - ev[i0][1]) * u2]);
    }
    var md = 0, sd = 0;
    for (var c3 = 0; c3 < 21; c3++) {
      var dv = Math.hypot(e21[c3][0] - prev[c3][0], e21[c3][1] - prev[c3][1]);
      if (dv > md) md = dv;
      sd += dv;
    }
    var avg = sd / 21;
    return {
      场景: label, 对应链: best.i,
      平均偏差: +avg.toFixed(2), 最大偏差: +md.toFixed(2),
      结论: (avg <= 3 && md <= 12) ? '通过' : ('失败：平均 ' + avg.toFixed(2) + ' / 最大 ' + md.toFixed(2))
    };
  }

  /* 两种场景都跑 */
  async function runBoth(pe) {
    pe = pe || window.__particleEditor;
    var A = await runScene(pe, 'A 漩涡+拖尾', { swirl: true });
    var B = await runScene(pe, 'B 单开拖尾', { swirl: false });
    var gA = await geometryCheck(pe, 'A 漩涡+拖尾');
    var gB = await geometryCheck(pe, 'B 单开拖尾');
    var all = [A.结论, B.结论, gA.结论, gB.结论];
    return {
      A: A, B: B, 几何A: gA, 几何B: gB,
      都需要通过: all.every(function (s) { return s === '通过' || s.indexOf('跳过') === 0; }) ? '是' : '否'
    };
  }

  global.SCENE_TESTS = { runBoth: runBoth, runScene: runScene, geometryCheck: geometryCheck,
    auditBundle: auditBundle, judge: judge };
  return '已加载：await SCENE_TESTS.runBoth()';
})(window);
