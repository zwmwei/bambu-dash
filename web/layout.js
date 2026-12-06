/* ============================================================
 * P2S 看板 · 果冻弹簧布局引擎 v3
 * - 自动分栏 / 自动装箱（无空洞、无重叠）
 * - 拖动时实时排序，邻近卡片 FLIP 弹簧让位
 * - 右下角手柄吸附式改宽度（跨越 2 栏）和高度
 * - 布局持久化，窗口缩放自适应
 * ============================================================ */
(function () {
  'use strict';

  /* ---------- 注入样式（覆盖旧版自由绝对定位样式） ---------- */
  var css = document.createElement('style');
  css.id = 'jellyLayoutCss';
  css.textContent = [
    '#board{position:relative!important;width:100%;min-height:0!important;',
    '  margin-top:2px;transition:height .38s cubic-bezier(.22,1,.36,1)}',
    '.tile{position:absolute!important;transform-origin:0 0;will-change:transform;',
    '  transition:box-shadow .24s ease,border-color .24s ease,filter .24s ease;',
    '  box-shadow:0 6px 18px rgba(0,0,0,.22)}',
    '.tile:hover{box-shadow:0 12px 28px rgba(0,0,0,.32)}',
    '.tile.dragging{opacity:1!important;z-index:1000!important;',
    '  border-color:rgba(0,193,106,.7)!important;filter:saturate(1.18);',
    '  box-shadow:0 26px 64px rgba(0,0,0,.62),0 0 0 1px rgba(0,193,106,.42)!important}',
    '.tile.landed{z-index:900!important}',
    '.tile-rz{transition:filter .2s ease}',
    '.tile-rz:hover{filter:brightness(1.8)}',
    '.board-tools{position:fixed;right:14px;bottom:14px;z-index:900;display:flex;gap:8px}',
    '.board-tools button{font:inherit;font-size:12px;font-weight:650;color:var(--dim);',
    '  background:rgba(19,25,32,.92);border:1px solid var(--line);border-radius:10px;',
    '  padding:8px 12px;cursor:pointer;backdrop-filter:blur(6px);',
    '  transition:transform .3s cubic-bezier(.34,1.56,.64,1),color .2s,border-color .2s,background .2s}',
    '.board-tools button:hover{color:var(--txt);border-color:rgba(0,193,106,.5);',
    '  background:rgba(0,193,106,.12);transform:translateY(-2px) scale(1.045)}',
    '.board-tools button:active{transform:translateY(0) scale(.96)}',
    '.board.is-dragging .tile:not(.dragging){pointer-events:none}',
    '.tile-hint{font-size:10px;color:var(--dim2);opacity:.65;margin-left:8px}',
    '@media (max-width:600px){.board-tools{right:8px;bottom:8px}.board-tools button{padding:7px 9px;font-size:11px}}'
  ].join('\n');
  (document.head || document.documentElement).appendChild(css);

  var board = document.getElementById('board');
  var topbar = document.querySelector('.topbar');
  if (!board && topbar) {
    board = document.createElement('div');
    board.id = 'board';
    topbar.parentNode.insertBefore(board, topbar.nextSibling);
  }
  if (!board) return;

  /* ---------- 建立模块 ---------- */
  var JOG = document.querySelector('.jog-card');
  var defs = [
    { k: 'status',  t: '打印状态' },
    { k: 'camera',  t: '摄像头' },
    { k: 'control', t: '打印控制' },
    { k: 'jog',     t: 'X / Y 点动' },
    { k: 'files',   t: '打印机文件' },
    { k: 'ams',     t: '耗材 AMS' },
    { k: 'chart',   t: '温度曲线' },
    { k: 'meta',    t: '设备信息' }
  ];
  var elements = {
    status:  [document.getElementById('tcardWrap')],
    camera:  [document.getElementById('camCard')],
    control: [document.getElementById('ctrlBox'), document.getElementById('ctrlNote')],
    jog:     [JOG],
    files:   [document.getElementById('fileWrap')],
    ams:     [document.getElementById('amsCard')],
    chart:   [document.getElementById('chartCard')],
    meta:    [document.getElementById('metaWrap')]
  };
  var DEFAULT_KEYS = defs.map(function (d) { return d.k; });

  var tiles = {};
  defs.forEach(function (d) {
    var el = document.createElement('section');
    el.className = 'tile';
    el.setAttribute('data-tile', d.k);
    var hd = document.createElement('div');
    hd.className = 'tile-hd';
    hd.title = '按住拖动排序';
    hd.innerHTML = '<span class="tt">' + d.t + '</span><span class="grip">⠿</span>';
    var bd = document.createElement('div');
    bd.className = 'tile-bd';
    var rz = document.createElement('div');
    rz.className = 'tile-rz';
    rz.title = '拖动：横向改宽度 / 纵向改高度（自动吸附）';
    el.appendChild(hd); el.appendChild(bd); el.appendChild(rz);
    (elements[d.k] || []).forEach(function (x) { if (x) bd.appendChild(x); });
    board.appendChild(el);
    tiles[d.k] = el;
  });
  var cwOld = document.getElementById('ctrlWrap');
  if (cwOld && cwOld.parentNode) cwOld.parentNode.removeChild(cwOld);

  var tools = document.querySelector('.board-tools');
  if (!tools) {
    tools = document.createElement('div');
    tools.className = 'board-tools';
    document.body.appendChild(tools);
  }
  tools.innerHTML =
    '<button id="btnTidy" title="按当前顺序重新装箱">✨ 自动整理</button>' +
    '<button id="btnResetLayout" title="恢复默认顺序和大小">↺ 恢复默认</button>';

  /* ---------- 状态 ---------- */
  var KEY = 'bambu_dash_layout_v3';
  var GAP = 10;
  var MINH = { status: 150, camera: 150, control: 88, jog: 170,
               files: 170, ams: 120, chart: 130, meta: 105 };
  var BASEH = { status: 270, camera: 150, control: 118, jog: 262,
                files: 330, ams: 170, chart: 195, meta: 150 };

  function defaults() {
    var sizes = {};
    DEFAULT_KEYS.forEach(function (k) { sizes[k] = { span: 1, h: BASEH[k] || 200 }; });
    return { order: DEFAULT_KEYS.slice(), sizes: sizes };
  }
  function loadState() {
    try {
      var o = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (o && o.order && o.sizes &&
          o.order.length === DEFAULT_KEYS.length &&
          DEFAULT_KEYS.every(function (k) {
            return o.order.indexOf(k) >= 0 && o.sizes[k] &&
                   typeof o.sizes[k].span === 'number' && typeof o.sizes[k].h === 'number';
          })) return o;
    } catch (e) {}
    return defaults();
  }
  var state = loadState();
  function saveState() {
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {}
  }

  /* ---------- 自动分栏 / 自动装箱 ---------- */
  var rects = {};   // k -> {x,y,w,h}
  var cols = 1, unit = 0;

  function columnCount(W) {
    return W >= 1500 ? 4 : (W >= 1000 ? 3 : (W >= 620 ? 2 : 1));
  }
  function targetHeight(k, w) {
    if (k === 'camera') return Math.max(state.sizes[k].h, Math.round(w * 9 / 16) + 54);
    return Math.max(MINH[k] || 100, state.sizes[k].h);
  }
  function compute() {
    var W = Math.max(280, board.clientWidth || window.innerWidth - 24);
    cols = columnCount(W);
    unit = (W - GAP * (cols - 1)) / cols;
    var heights = [];
    for (var i = 0; i < cols; i++) heights.push(0);
    var out = {};
    state.order.forEach(function (k) {
      var span = Math.max(1, Math.min(cols, state.sizes[k].span || 1));
      var w = span * unit + GAP * (span - 1);
      var h = targetHeight(k, w);
      var start = 0, best = Infinity;
      for (var i = 0; i <= cols - span; i++) {
        var y = heights[i];
        for (var j = i + 1; j < i + span; j++) y = Math.max(y, heights[j]);
        if (y < best - 0.5) { best = y; start = i; }
      }
      out[k] = { x: Math.round(start * (unit + GAP)), y: Math.round(best),
                 w: Math.round(w), h: Math.round(h), span: span };
      for (var n = start; n < start + span; n++) heights[n] = best + h + GAP;
    });
    return { rects: out, total: Math.max.apply(null, heights) };
  }

  /* ---------- 弹簧 FLIP ---------- */
  var active = new WeakMap();
  function cancelAnim(el) {
    var a = active.get(el);
    if (a) { try { a.cancel(); } catch (e) {} active.delete(el); }
  }
  function spring(el, from, opt) {
    opt = opt || {};
    var k = opt.k || 420, c = opt.c || 26, dur = opt.duration || 470;
    var w0 = Math.sqrt(k), z = c / (2 * Math.sqrt(k));
    var wd = w0 * Math.sqrt(Math.max(0.0001, 1 - z * z));
    var frames = [];
    for (var t = 0; t < dur; t += 16) {
      var tt = t / 1000;
      var p = Math.exp(-z * w0 * tt) *
              (Math.cos(wd * tt) + (z * w0 / wd) * Math.sin(wd * tt));
      frames.push({
        offset: t / dur,
        transform: 'translate(' + (from.dx * p).toFixed(2) + 'px,' +
                   (from.dy * p).toFixed(2) + 'px) scale(' +
                   (1 + (from.sx - 1) * p).toFixed(4) + ',' +
                   (1 + (from.sy - 1) * p).toFixed(4) + ')'
      });
    }
    frames.push({ offset: 1, transform: 'translate(0px,0px) scale(1,1)' });
    var a = el.animate(frames, {
      duration: dur, easing: 'linear', fill: 'backwards', delay: opt.delay || 0
    });
    active.set(el, a);
    a.onfinish = function () { if (active.get(el) === a) active.delete(el); };
  }

  function geometry(el, r) {
    el.style.left = r.x + 'px'; el.style.top = r.y + 'px';
    el.style.width = r.w + 'px'; el.style.height = r.h + 'px';
  }
  function flip(el, from, opt) {
    if (Math.abs(from.dx) < 0.6 && Math.abs(from.dy) < 0.6 &&
        Math.abs(from.sx - 1) < 0.004 && Math.abs(from.sy - 1) < 0.004) return;
    spring(el, from, opt);
  }

  var layoutSeq = 0;
  function layout(animate, skipKey) {
    var seq = ++layoutSeq;
    /* First：先读视觉位置（含正在进行的弹簧 / 拖拽 transform） */
    var br = board.getBoundingClientRect();
    var first = {};
    DEFAULT_KEYS.forEach(function (k) {
      var el = tiles[k];
      if (!el) return;
      var r = el.getBoundingClientRect();
      first[k] = { x: r.left - br.left, y: r.top - br.top, w: r.width, h: r.height };
    });
    var res = compute();
    rects = res.rects;
    DEFAULT_KEYS.forEach(function (k) {
      if (k === skipKey) return;             // 拖拽中的卡片位置由指针控制
      var el = tiles[k], r = rects[k], f = first[k];
      if (!el || !r) return;
      cancelAnim(el);
      geometry(el, r);
      if (animate && f && f.w > 0) {
        flip(el, {
          dx: f.x - r.x, dy: f.y - r.y,
          sx: f.w / r.w, sy: f.h / r.h
        }, { delay: (seq === layoutSeq && animate === 'stagger')
               ? DEFAULT_KEYS.indexOf(k) * 26 : 0 });
      }
    });
    board.style.height = Math.max(res.total, 200) + 'px';
  }

  /* ---------- 拖拽排序 ---------- */
  var drag = null;
  function beginDrag(k, hd, e) {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (e.target.closest('button,a,input,select,.tile-rz')) return;
    e.preventDefault();
    var el = tiles[k], r = rects[k];
    if (!r) return;
    cancelAnim(el);
    try { hd.setPointerCapture(e.pointerId); } catch (err) {}
    drag = {
      k: k, el: el, hd: hd, pid: e.pointerId,
      sx: e.clientX, sy: e.clientY, ax: r.x + r.w / 2, ay: r.y + r.h / 2,
      dx: 0, dy: 0, lx: e.clientX, lt: performance.now(), moved: false
    };
    el.classList.add('dragging');
    board.classList.add('is-dragging');
    hd.addEventListener('pointermove', moveDrag);
    hd.addEventListener('pointerup', endDrag);
    hd.addEventListener('pointercancel', endDrag);
  }
  function moveDrag(e) {
    if (!drag || e.pointerId !== drag.pid) return;
    drag.dx = e.clientX - drag.sx;
    drag.dy = e.clientY - drag.sy;
    if (Math.abs(drag.dx) + Math.abs(drag.dy) > 4) drag.moved = true;
    var now = performance.now(), dt = Math.max(8, now - drag.lt);
    var vx = (e.clientX - drag.lx) / dt;
    drag.lx = e.clientX; drag.lt = now;
    var tilt = Math.max(-2.2, Math.min(2.2, vx * 1.6));
    drag.el.style.transform =
      'translate(' + drag.dx.toFixed(1) + 'px,' + drag.dy.toFixed(1) + 'px) ' +
      'rotate(' + tilt.toFixed(2) + 'deg) scale(1.035,.985)';

    /* 指针落在哪个卡片附近，就插到它前面/后面 */
    var cx = drag.ax + drag.dx, cy = drag.ay + drag.dy;
    var best = null, bestD = Infinity, after = false;
    state.order.forEach(function (o) {
      if (o === drag.k) return;
      var r = rects[o]; if (!r) return;
      var px = r.x + r.w / 2, py = r.y + r.h / 2;
      var d = Math.sqrt((cx - px) * (cx - px) + (cy - py) * (cy - py));
      if (d < bestD) {
        bestD = d; best = o;
        after = (cy > py + r.h * 0.16) ||
                (Math.abs(cy - py) <= r.h * 0.16 && cx > px);
      }
    });
    if (!best) return;
    var own = rects[drag.k];
    var ownD = own ? Math.sqrt((cx - own.x - own.w / 2) * (cx - own.x - own.w / 2) +
                               (cy - own.y - own.h / 2) * (cy - own.y - own.h / 2)) : Infinity;
    if (bestD > ownD * 0.9) return;   // 迟滞，避免来回抖
    var arr = state.order.filter(function (o) { return o !== drag.k; });
    var at = arr.indexOf(best);
    if (at < 0) return;
    arr.splice(at + (after ? 1 : 0), 0, drag.k);
    if (arr.join('|') !== state.order.join('|')) {
      state.order = arr;
      layout(true, drag.k);
    }
  }
  function endDrag(e) {
    if (!drag || e.pointerId !== drag.pid) return;
    var d = drag; drag = null;
    d.hd.removeEventListener('pointermove', moveDrag);
    d.hd.removeEventListener('pointerup', endDrag);
    d.hd.removeEventListener('pointercancel', endDrag);
    try { d.hd.releasePointerCapture(d.pid); } catch (err) {}
    d.el.classList.remove('dragging');
    board.classList.remove('is-dragging');
    cancelAnim(d.el);
    var r = rects[d.k];
    var cur = d.el.getBoundingClientRect(), br = board.getBoundingClientRect();
    if (!r) return;
    var from = { dx: cur.left - br.left - r.x, dy: cur.top - br.top - r.y,
                 sx: cur.width / r.w, sy: cur.height / r.h };
    d.el.style.transform = '';
    geometry(d.el, r);
    d.el.classList.add('landed');
    flip(d.el, from, { k: 360, c: 22, duration: 560 });
    setTimeout(function () { d.el.classList.remove('landed'); }, 600);
    saveState();
  }

  /* ---------- 吸附式缩放 ---------- */
  var resize = null;
  function beginResize(k, rz, e) {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault(); e.stopPropagation();
    try { rz.setPointerCapture(e.pointerId); } catch (err) {}
    resize = {
      k: k, rz: rz, pid: e.pointerId, sx: e.clientX, sy: e.clientY,
      span: state.sizes[k].span || 1, h: state.sizes[k].h, unit: unit
    };
    rz.addEventListener('pointermove', moveResize);
    rz.addEventListener('pointerup', endResize);
    rz.addEventListener('pointercancel', endResize);
  }
  function moveResize(e) {
    if (!resize || e.pointerId !== resize.pid) return;
    var step = Math.max(80, resize.unit * 0.55);
    var span = Math.max(1, Math.min(cols,
      resize.span + Math.round((e.clientX - resize.sx) / step)));
    var raw = resize.h + (e.clientY - resize.sy);
    var h = Math.max(MINH[resize.k] || 100, Math.min(720, Math.round(raw / 10) * 10));
    if (span !== state.sizes[resize.k].span || h !== state.sizes[resize.k].h) {
      state.sizes[resize.k].span = span;
      state.sizes[resize.k].h = h;
      layout(true);
    }
  }
  function endResize(e) {
    if (!resize || e.pointerId !== resize.pid) return;
    var rz = resize.rz; resize = null;
    rz.removeEventListener('pointermove', moveResize);
    rz.removeEventListener('pointerup', endResize);
    rz.removeEventListener('pointercancel', endResize);
    try { rz.releasePointerCapture(e.pointerId); } catch (err) {}
    saveState();
  }

  /* ---------- 事件绑定 ---------- */
  DEFAULT_KEYS.forEach(function (k) {
    var el = tiles[k];
    el.querySelector('.tile-hd').addEventListener('pointerdown', function (e) {
      beginDrag(k, this, e);
    });
    el.querySelector('.tile-rz').addEventListener('pointerdown', function (e) {
      beginResize(k, this, e);
    });
    /* 键盘可达性：标题栏聚焦后 ← → ↑ ↓ 移动模块 */
    var hd = el.querySelector('.tile-hd');
    hd.tabIndex = 0;
    hd.addEventListener('keydown', function (e) {
      var map = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 };
      if (!(e.key in map)) return;
      e.preventDefault();
      var i = state.order.indexOf(k), j = Math.max(0, Math.min(state.order.length - 1, i + map[e.key]));
      if (i === j) return;
      var arr = state.order.slice();
      arr.splice(i, 1); arr.splice(j, 0, k);
      state.order = arr; saveState(); layout('stagger');
    });
  });

  document.getElementById('btnResetLayout').onclick = function () {
    if (!confirm('恢复默认顺序和大小？（清除已保存的布局）')) return;
    state = defaults(); saveState(); layout('stagger');
  };
  document.getElementById('btnTidy').onclick = function () {
    layout('stagger');
  };

  var rtimer = null, lastW = 0;
  function onResize() {
    if (Math.abs((board.clientWidth || 0) - lastW) < 2) return;
    clearTimeout(rtimer);
    rtimer = setTimeout(function () {
      lastW = board.clientWidth || 0;
      layout(true);
    }, 90);
  }
  window.addEventListener('resize', onResize);
  if (window.ResizeObserver) {
    new ResizeObserver(onResize).observe(board);
  }

  /* ---------- 首次渲染 ---------- */
  lastW = board.clientWidth || 0;
  layout(false);
  requestAnimationFrame(function () { layout(false); });
})();
