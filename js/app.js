/**
 * app.js —— 界面与流程
 *
 * 流程：图片 → (可选)模型定位印章区域 → 经典算法抠笔画 → 透明 PNG
 */
(function () {
  'use strict';

  var MAX_PREVIEW = 1800;

  var PRESETS = {
    // 标准透明章：冲 WPS / 电子章素材那种"纯色实心 + 1px 柔边 + 章内干净"的观感。
    // 关键在 flatInk（内部实心、去掉纸纹灰雾）+ colorize 100（印色平涂）
    // + smallTextConnect（编号点状笔画连成线），所以数字不会再糊成一串虚边。
    std: { label: '标准透明', auto: true, sensitivity: 68, softness: 22, strength: 52, crisp: 46, autoNarrow: 42, weight: 0, bridge: 25, despeckle: 45, circleTrim: 60, colorize: 100, closeK: 1, fillHoles: true, solidify: true, pureInk: true, deink: true, thinRecover: 55, softEdge: true, microStroke: true, smallTextBoost: true, rescueFaint: true, flatInk: true, smallTextConnect: false, smallTextR: 1, flatGrow: 0, flatLo: 0.46, flatHi: 0.80, blobReject: true },
    auto: { label: '自动匹配', auto: true, sensitivity: 58, softness: 64, strength: 32, crisp: 38, autoNarrow: 58, weight: -6, bridge: 14, despeckle: 60, colorize: 26, thinRecover: 40 },
    scan: { label: '扫描件', sensitivity: 62, softness: 35, strength: 45, crisp: 50, autoNarrow: 55, bridge: 25, despeckle: 55, colorize: 50 },
    // 手机拍照：以前 weight=-15 + bridge=32 会先把笔画 minFilter 一遍再硬阈值，
    // 弱笔画被切成断笔、零星碎点（实测 A 图 24 个碎块、E 图 53 个）。现在收细减半、
    // 桥接减半、去杂点提高，糊图只靠 crisp/autoNarrow 收边，不靠"先削再切"。
    photo: { label: '手机拍照', sensitivity: 58, softness: 64, strength: 32, crisp: 38, autoNarrow: 58, weight: -6, bridge: 14, despeckle: 60, colorize: 26, thinRecover: 40 },
    faint: { label: '淡章加重', sensitivity: 82, softness: 55, strength: 85, crisp: 20, autoNarrow: 60, bridge: 40, despeckle: 30, colorize: 80 },
    // 压在黑字上：只取红墨、剔除正文黑字。关键不要再收细（weight=0，否则 1~2px 细红环被削断成虚线）、
    // 印色平涂到 100（红环饱满连续）、blobReject 去掉章内印泥团/黑字残块。实测干净红章碎片 232→32、压正文 74→59。
    overtext: { label: '压在黑字上', sensitivity: 62, softness: 42, strength: 50, crisp: 36, autoNarrow: 44, weight: 0, bridge: 24, despeckle: 48, colorize: 100, blobReject: true },
    dirty: { label: '斑驳老章', sensitivity: 60, softness: 45, strength: 50, crisp: 45, autoNarrow: 65, bridge: 20, despeckle: 75, colorize: 70 },
    original: { label: '保持原色', sensitivity: 55, softness: 45, strength: 50, crisp: 35, autoNarrow: 60, bridge: 30, despeckle: 45, colorize: 0 },
    texture: { label: '保留印泥', auto: false, sensitivity: 44, softness: 64, strength: 4, crisp: 8, autoNarrow: 0, weight: -4, bridge: 0, despeckle: 34, circleTrim: 60, colorize: 0, closeK: 0, fillHoles: false, solidify: false, pureInk: false, deink: true, thinRecover: 55, softEdge: true, blobReject: true },
    // 混合档（手动档：想要印泥质感时自己点）：保住印泥浓淡/边缘渐隐，但不把墨吸成一块纯色板。
    // 实测这档的"柔"来自 crisp 太低 + 去杂点太松，自动推荐给糊图时看起来最糊 —— 所以
    // 收边从 12 提到 30、去杂点 30→50、桥接 20→12，仍不补洞/不实心/不纯墨，质感留着。
    hybrid: { label: '质感清晰', auto: true, strength: 12, crisp: 30, autoNarrow: 45, weight: -6, bridge: 12, despeckle: 50, colorize: 12, fillHoles: false, solidify: false, pureInk: false, closeK: 0, softEdge: true, smallTextBoost: true, sensitivity: 58, softness: 60, thinRecover: 42, blobReject: true },
    blue: { label: '蓝章', colorMode: 'blue', sensitivity: 58, softness: 45, strength: 50, crisp: 40, autoNarrow: 65, bridge: 30, despeckle: 45, colorize: 60 },
    // ---- 三个"疑难档"强预设（手动点，专门榨取算法极限）----
    // 极限救章：斑驳/褪色老章。高灵敏度+高提实把半透明淡环、断字拉浓拉实，
    // 平涂 flatLo 0.36 让浓章环变单线干净（淡到 faint 都能吃掉的极淡章仍推荐 faint）。
    // 实测 09 斑驳老章：环补成单线实心、文字浓实（frag 73，与 hybrid 66 相当但更浓）。
    extreme: { label: '极限救章', auto: false, sensitivity: 88, softness: 60, strength: 90, crisp: 24, autoNarrow: 64, weight: 4, bridge: 28, despeckle: 34, colorize: 84, circleTrim: 30, closeK: 0, thinRecover: 80, smallTextConnect: false, rescueFaint: true, flatInk: true, flatLo: 0.36, flatHi: 0.74, flatGrow: 0, blobReject: false, smartStar: true, solidUniform: true, solidUniformLo: 0.22, solidUniformHi: 0.55 },
    // 断环缝合：圆环在最淡那几段断开（点状印泥/褪色）。强桥接+平涂只补环缺口不糊字，
    // circleTrim 0 不裁边（给补全的环留空间）。实测 09 断环被缝完整、04 椭圆与 std 一致。
    // 断环缝合（强平涂档）：强桥接+平涂把淡环/断环拉实。注意它靠阈值化重绘，
    // 书法体/编号会被削得偏硬，字变形时改用下面的「保真补章」。
    ringfix: { label: '断环缝合', auto: false, sensitivity: 62, softness: 38, strength: 55, crisp: 44, autoNarrow: 40, weight: 0, bridge: 40, despeckle: 42, colorize: 100, circleTrim: 30, closeK: 1, thinRecover: 64, rescueFaint: true, flatInk: true, flatLo: 0.42, flatHi: 0.78, flatGrow: 0, blobReject: true, smartRing: true, smartStar: true, solidUniform: true, solidUniformLo: 0.22, solidUniformHi: 0.55 },
    // 保真补章：直接在「忠实去底」的 1:1 原色结果上补环/补星、清异常墨团，
    // 不做阈值化重绘、不改字形——书法体的飞白/粗细/编号原样保留，只把结构的真空缺口补上。
    // 补的弧段用本图真实印色（章内取色），所以和原章同色，不是硬涂一块新色。
    refix: { label: '保真补章', auto: false, faithful: true, faithPush: true, faithPushLo: 0.16, faithPushHi: 0.46, faithPushTint: 0.30, smartRing: true, smartStar: true, blobReject: true },
    // 重糊高清（拍照去阴影）：手机拍照带灰阴影时，satLo/satHi 用 (红-蓝) 专一度把中灰阴影
    // 压掉（阴影 red-blue 仅 32~42，红墨 138~148），只留鲜红印墨。实测 08 顶部阴影消失。
    reblur: { label: '重糊高清', auto: false, sensitivity: 54, softness: 48, strength: 42, crisp: 38, autoNarrow: 50, weight: -2, bridge: 26, despeckle: 52, colorize: 92, circleTrim: 50, closeK: 1, thinRecover: 58, flatInk: true, flatLo: 0.46, flatHi: 0.82, flatGrow: 0, blobReject: true, satLo: 46, satHi: 58 },
    // 忠实去底：不做红/蓝门控，按离纸白距离去底、保留原色。源图已够清楚、只想
    // 1:1 去纸底时用（红章 + 深色编号那种，标准档会把编号当黑字削淡）。
    raw: { label: '忠实去底', auto: false, faithful: true },
    // 保真实心章：一键出干净实心红章。底座用「保真补章」(1:1 保字形)，
    // 用 faithPushTint 把墨染成统一印色（保留 alpha 结构，不啃字）。不再自动补孔——
    // 预览分辨率下自动补孔会把缩放蒙版叠成淡红网点/气泡反而更乱，补孔交给手动「补空洞」。
    solid: { label: '保真实心章', auto: false, base: 'refix', faithPushTint: 0.9, post: 'solid' },
    // 一键智能修复：把任意章（淡/老/斑驳/压正文）一键修成"干净实心电子章"。
    // 走「保真底」(faithful)——1:1 保住字形/笔画/编号，绝不做阈值化重绘（强平涂档会把带纹理的
    // 密排字糊成一团，实测 原本章.png）。在忠实去底基础上做"色素计算 + 补色 + 填充"：
    //   · faithRedGate：按通道专一度把灰/黑的正文清零 → 压字图不再整页留字；
    //   · faithPush + faithPushTint:1.0：把有印像素按墨量提满、并统一成同一印色（消除打印颗粒/
    //     褪色浓淡）→ 出"实心、均匀、干净"的电子章观感（不再"发旧"）；
    //   · smartRing/smartStar 补断环缺口/五角星；blobReject 去印泥团。
    // 保真 + 实心 + 匀色 + 去正文，且快（~100–200ms/张）。
    smartfix: { label: '一键智能修复', auto: false, faithful: true, faithRedGate: true, faithPush: true, faithPushLo: 0.10, faithPushHi: 0.36, faithPushTint: 1.0, sealColorStandard: true, smartRing: true, smartStar: true, blobReject: true }
  };

  // 默认一套（自动匹配会在此基础上按图微调）
  var BASE_OPTS = {
    colorMode: 'auto',
    sensitivity: 58,
    softness: 72,
    strength: 32,
    crisp: 28,
    autoNarrow: 58,
    weight: -15,
    bridge: 32,
    despeckle: 45,
    circleTrim: 60,
    colorize: 26,
    sealColor: '#cf0f1c',
    closeK: 1,
    fillHoles: true,
    solidify: true,
    deink: true,
    pureInk: true,
    thinRecover: 60,
    faithPushStrength: 1,  // 保真档「提实强度」：1=推满实心；0=不提实（文字 1:1 保真）；中间按比例
    softEdge: true,
    repair: true,
    microStroke: true,     // 小字 / 编号单独按笔画结构算
    smallTextBoost: true,  // 小字整块按自身峰值重归一（编号不再只剩细丝）
    endGuard: true,        // 细结构端头保护（内弧/笔画末端保留源图的渐隐，不被切成平口）
    mirror: false,         // 水平镜像（扫描件反放、背面透印时用）
flatInk: false,        // 标准透明章：内部实心 + 1px 柔边 + 印色平涂（WPS/电子章观感）
smallTextConnect: false, // 小字/编号点状笔画连成线（配合 flatInk 用）
blobReject: false,       // 剔除章内大块实心污渍（指纹、印泥团）
finalClean: true,        // 输出前再清一次孤立小碎点
    auto: true
  };

  var S = {
    items: [],
    active: -1,
    engine: 'classic',     // classic | ai
    locate: true,
    aiSlide: false,        // 滑窗定位：模型按原生尺度逐窗找章（多章页少丢章、正文不误检），慢一些
    roiRefine: true,       // ROI 收紧：按墨迹外接框重算交给算法的框（保住 2 倍超采样）
    splitMulti: true,      // 一页多章：一个框里有多枚章时按墨迹连通块拆开
    autoDeskew: true,      // 整页摆正：按正文倾斜角把整张图转回来（估不准就不动）
    autoPreset: true,      // 自动预设：默认开（用户 2026-11-24 明确要求）。逐图按章的样子选档；
                           // 手动点过预设后不再覆盖（presetManual）。
                           // 选好的「标准透明」换成别的档。
    presetManual: false,   // 用户手动点过预设后，不再用推荐覆盖
    smartfix: false,       // 「一键智能修复」开启：逐图按信号自适应算修复策略（不写死一套参数）
    rec: null,             // 当前图的推荐结果 {key,label,reason}
    view: 'result',
    previewSize: 'fit',   // fit | 40mm（40mm = 国标公章直径，300dpi 即 472px）
    compare: false,
    compareX: 0.5,         // 对比分割线位置（0~1，相对图片矩形），可拖动
    outSize: 'orig',       // orig | 472（40mm）| 496（42mm）
    outDpi: 300,           // 导出 dpi：和尺寸一起算像素，并写进 PNG 的 pHYs（打印/贴文档用）
    previewDpi: 'fit',     // 工具栏「预览DPI」：fit(自适应) | 150 | 300 | 600，仅影响预览显示
    opts: optsForPreset('std'),
    preset: 'std',
    modelKey: '',          // 空 = 用 models/models.json 里的 active
    tool: null,            // null | brush | eraser（左侧竖向工具条当前工具）
    brush: 14,             // 笔头直径，按「结果」显示画布的像素算
    busy: false,
    ref: null              // 参考样章（同章修复用）：{width,height,data(RGBA),alpha(0-255),geom,name}
  };

  var el = {};
  function $(id) { return document.getElementById(id); }

  /* ---------------- 工具 ---------------- */
  function say(msg) {
    el.statusText.textContent = msg;
  }

  var toastTimer = 0;
  function toast(msg, kind) {
    var t = el.toast;
    t.textContent = msg;
    t.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.className = 'toast'; }, 2600);
  }

  function nextFrame() {
    return new Promise(function (r) { requestAnimationFrame(function () { r(); }); });
  }

  // 让出两拍（rAF + 宏任务）再进同步计算：保证浏览器真的把 loading 文案画出来，否则永远看不到
  function paintYield() {
    return nextFrame().then(function () {
      return new Promise(function (r) { setTimeout(r, 0); });
    });
  }

  /* ---------------- 处理中 loading ----------------
   * 浏览器在同一帧里跑同步计算时不会重绘，所以直接 show() 再算，用户看不到 loading。
   * busyDo 先亮出胶囊、让出一帧（rAF + setTimeout），再把真正的计算放进去。
   * 计数器支持嵌套：批量里每张图的处理不会把外层 loading 提前关掉。
   */
  var busyDepth = 0;
  function busyOn(msg) {
    busyDepth++;
    if (el.busyMsg && msg) el.busyMsg.textContent = msg;
    if (el.busy) el.busy.classList.add('show');
    if (el.stage) el.stageBody.classList.add('busy-lock');
  }
  function busyOff() {
    busyDepth = Math.max(0, busyDepth - 1);
    if (!busyDepth) {
      if (el.busy) el.busy.classList.remove('show');
      if (el.stage) el.stageBody.classList.remove('busy-lock');
    }
  }
  function busyText(msg) { if (el.busyMsg && msg) el.busyMsg.textContent = msg; }
  function busyDo(msg, fn) {
    busyOn(msg);
    return nextFrame().then(function () {
      return new Promise(function (r) { setTimeout(r, 0); });
    }).then(function () {
      return typeof fn === 'function' ? fn() : fn;
    }).then(function (v) { busyOff(); return v; },
            function (e) { busyOff(); throw e; });
  }

  function fmtSize(w, h) { return w + ' × ' + h; }

  // 大图提示：经典算法在主线程同步跑，像素越多越久，让 loading 文案带上预期，避免以为卡死
  function bigHint(it) {
    var c = it && it.srcPreview;
    if (!c) return '';
    return (c.width * c.height >= 2000000) ? '（图较大，约需数秒）' : '';
  }

  /* ---------------- 文件队列 ---------------- */

  function addFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []).filter(function (f) {
      return f && /^image\//.test(f.type);
    });
    if (!files.length) return;
    files.forEach(function (f) {
      S.items.push({ id: Math.random().toString(36).slice(2), file: f, name: f.name, status: 'idle', edits: [] });
    });
    renderThumbs();
    if (S.active < 0) selectItem(0);
    else if (S.items.length === files.length) selectItem(0);
    say('已加入 ' + files.length + ' 张，共 ' + S.items.length + ' 张');
  }

  function selectItem(i) {
    if (i < 0 || i >= S.items.length) return;
    // 切图前把这轮调好的参数记到当前这张图上，切回来还是它自己那套
    var cur = S.items[S.active];
    if (cur && S.active >= 0) cur.opts = Object.assign({}, S.opts);
    S.active = i;
    // 换了图：清掉上一张的"推荐锁定"，让这张按自己的样子重新推荐
    S.presetManual = false; S.rec = null;
    if (el.autoHint) { el.autoHint.hidden = true; clearTimeout(hintTimer); }
    var next = S.items[i];
    if (next && next.opts) { S.opts = Object.assign({}, BASE_OPTS, next.opts); }
    else { S.opts = Object.assign({}, BASE_OPTS, S.opts); }
    syncControls();
    renderThumbs();
    processActive();
  }

  function activeItem() {
    return S.items[S.active] || null;
  }

  function renderThumbs() {
    var list = el.thumbList;
    list.innerHTML = '';
    S.items.forEach(function (it, i) {
      var li = document.createElement('li');
      li.className = 'thumb' + (i === S.active ? ' on' : '');
      li.innerHTML =
        '<div class="thumb-img">' + (it.thumb ? '<img src="' + it.thumb + '" alt="">' : '<span>…</span>') + '</div>' +
        '<div class="thumb-meta"><b>' + (it.name.length > 16 ? it.name.slice(0, 15) + '…' : it.name) + '</b>' +
        '<small>' + (it.w ? fmtSize(it.w, it.h) : '未载入') + (it.status === 'done' ? ' · 已处理' : '') + (itHasEdits(it) ? ' · 已编辑' : '') + '</small></div>' +
        '<button class="thumb-x" title="移除">×</button>';
      li.addEventListener('click', function (e) {
        if (e.target.classList.contains('thumb-x')) {
          e.stopPropagation();
          S.items.splice(i, 1);
          if (S.active >= S.items.length) S.active = S.items.length - 1;
          renderThumbs();
          if (S.active >= 0) processActive(); else clearStage();
          return;
        }
        selectItem(i);
      });
      list.appendChild(li);
    });
  }

  function clearStage() {
    el.emptyHint.style.display = '';
    el.stageBody.classList.add('idle');
    var ctx = el.viewport.getContext('2d');
    ctx.clearRect(0, 0, el.viewport.width, el.viewport.height);
    el.imgMeta.textContent = '未选择图片';
  }

  /* ---------------- 载入图片 ---------------- */

  /** 把画布按"顺时针 deg"旋转（canvas 坐标，正 = 内容向右下倾斜） */
  function rotateCanvas(src, deg) {
    var w = src.width, h = src.height;
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(w / 2, h / 2);
    ctx.rotate(deg * Math.PI / 180);
    ctx.translate(-w / 2, -h / 2);
    ctx.drawImage(src, 0, 0);
    return c;
  }

  /** 整页摆正：估出正文倾斜角（返回 0 表示不转）；估不准就返回 0，宁可不动 */
  function estimateAngle(src) {
    if (!S.autoDeskew || !window.SealSkew || !window.SealSkew.estimatePage) return 0;
    var k = Math.min(1, 900 / Math.max(src.width, src.height));
    var tmp = src;
    if (k < 1) {
      tmp = document.createElement('canvas');
      tmp.width = Math.max(1, Math.round(src.width * k));
      tmp.height = Math.max(1, Math.round(src.height * k));
      var tc = tmp.getContext('2d', { willReadFrequently: true });
      tc.imageSmoothingQuality = 'high';
      tc.drawImage(src, 0, 0, tmp.width, tmp.height);
    }
    var tmpId = tmp.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, tmp.width, tmp.height);
    // 本身是透明 PNG（已抠好的章）：没有正文可摆正；而且 rotateCanvas 会铺白底、保持原尺寸，
    // 贴边的章一旋转就被转出边界裁掉（实测贴边椭圆章右侧被切）。直接不转。
    var _da = tmpId.data, _ta = tmp.width * tmp.height, _tc = 0;
    for (var _ai = 0; _ai < _ta; _ai++) { if (_da[_ai * 4 + 3] < 250) _tc++; }
    if (_tc > _ta * 0.02) return 0;
    var est = window.SealSkew.estimatePage(tmpId, {});
    if (!est.ok || Math.abs(est.angle) < 1.2) return 0;
    return est.angle;
  }

  function loadItem(it) {
    if (it.srcFull) return Promise.resolve(it);
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () {
        var c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        var _lc = c.getContext('2d', { willReadFrequently: true });
        _lc.drawImage(img, 0, 0);
        // 修复：透明 PNG 的 alpha 若被 canvas 丢失，透明背景会被压成"近黑不透明"，
        // 后续就会被当成"黑底红章"去抠，贴边的淡环被削断（实测右侧中段断开）。
        // 仅当"整张图完全不透明 + 大面积近黑低饱和像素"时，判定为丢失的透明背景并还原透明。
        if (img.width * img.height <= 8000000) {
          var _li = _lc.getImageData(0, 0, img.width, img.height), _ld = _li.data;
          var _ln = img.width * img.height, _opaque = true, _a;
          for (_a = 0; _a < _ln; _a++) { if (_ld[_a * 4 + 3] < 250) { _opaque = false; break; } }
          if (_opaque) {
            var _dark = 0, _b, _r, _g, _bl, _mx, _mn;
            for (_b = 0; _b < _ln; _b++) {
              _r = _ld[_b * 4]; _g = _ld[_b * 4 + 1]; _bl = _ld[_b * 4 + 2];
              _mx = _r > _g ? (_r > _bl ? _r : _bl) : (_g > _bl ? _g : _bl);
              _mn = _r < _g ? (_r < _bl ? _r : _bl) : (_g < _bl ? _g : _bl);
              if (_mx < 40 && _mx - _mn < 20) _dark++;
            }
            if (_dark > _ln * 0.15) {
              for (_b = 0; _b < _ln; _b++) {
                _r = _ld[_b * 4]; _g = _ld[_b * 4 + 1]; _bl = _ld[_b * 4 + 2];
                _mx = _r > _g ? (_r > _bl ? _r : _bl) : (_g > _bl ? _g : _bl);
                _mn = _r < _g ? (_r < _bl ? _r : _bl) : (_g < _bl ? _g : _bl);
                if (_mx < 40 && _mx - _mn < 20) _ld[_b * 4 + 3] = 0;
              }
              _lc.putImageData(_li, 0, 0);
            }
          }
        }
        it.srcFull = c;
        it.w = img.width; it.h = img.height;
        it.srcPreview = c;
        if (Math.max(img.width, img.height) > MAX_PREVIEW) {
          var k = MAX_PREVIEW / Math.max(img.width, img.height);
          var p = document.createElement('canvas');
          p.width = Math.round(img.width * k);
          p.height = Math.round(img.height * k);
          var pctx = p.getContext('2d', { willReadFrequently: true });
          pctx.imageSmoothingQuality = 'high';
          pctx.drawImage(c, 0, 0, p.width, p.height);
          it.srcPreview = p;
        }
        // 整页摆正（预览上估角，全分辨率与预览用同一角度转，保证坐标一致）
        var ang = estimateAngle(it.srcPreview);
        if (ang) {
          it.srcFull = rotateCanvas(it.srcFull, -ang);
          it.srcPreview = rotateCanvas(it.srcPreview, -ang);
          c = it.srcFull;
        }
        it.skew = ang || 0;
        // 缩略图
        var t = document.createElement('canvas');
        var tk = 96 / Math.max(img.width, img.height);
        t.width = Math.max(1, Math.round(img.width * tk));
        t.height = Math.max(1, Math.round(img.height * tk));
        t.getContext('2d', { willReadFrequently: true }).drawImage(c, 0, 0, t.width, t.height);
        it.thumb = t.toDataURL('image/jpeg', 0.7);
        it.status = 'idle';
        renderThumbs();
        resolve(it);
      };
      img.onerror = function () { reject(new Error('图片读取失败：' + it.name)); };
      img.src = URL.createObjectURL(it.file);
    });
  }

  /* ---------------- 模型定位 ---------------- */

  function ensureModel() {
    var want = S.modelKey || 'sealnet_int8';
    var st = SealAI.status();
    if (st.ready && st.name === want) return Promise.resolve({ name: st.name, size: st.size, cached: true });
    say('正在加载模型 ' + want + '（首次约 2 秒）…');
    return SealAI.loadModel(want).then(function (info) {
      el.modelBadge.textContent = '模型 ' + info.name + ' · 就绪';
      el.modelBadge.className = 'badge ok';
      if (el.modelHint) el.modelHint.textContent = '当前：' + info.name + '（输入 ' + info.size + 'px）· 找章/裁章用它；选「模型分割」时它的 alpha 直接当蒙版';
      return info;
    });
  }

  function normalizeRegions(regions, w, h) {
    return regions.map(function (r) {
      return { nx: r.x / w, ny: r.y / h, nw: r.w / w, nh: r.h / h, area: r.area };
    });
  }

  function ensureRegions(it) {
    if (it.regions) return Promise.resolve(it.regions);
    return ensureModel().then(function () {
      return SealAI.segment(it.srcPreview, { slide: S.aiSlide });
    }).then(function (seg) {
      it.regions = normalizeRegions(seg.regions, it.srcPreview.width, it.srcPreview.height);
      it.maskCanvas = seg.maskCanvas;
      it.segMs = seg.ms;
      return it.regions;
    });
  }

  /* ---------------- 抠图 ---------------- */

  function rectOf(src, box) {
    var c = document.createElement('canvas');
    c.width = Math.round(box.w); c.height = Math.round(box.h);
    c.getContext('2d', { willReadFrequently: true }).drawImage(src, box.x, box.y, box.w, box.h, 0, 0, c.width, c.height);
    return c;
  }

  function toCanvas(rgba, w, h) {
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    var id = ctx.createImageData(w, h);
    // 蒙版是"每像素一个 alpha 值"（长度 w*h），不是 RGBA（长度 w*h*4）。
    // 旧版直接 set 进去，等于把 alpha 流按像素字节线性铺开 → 蒙版视图和导出全是错位的。
    if (rgba.length === w * h) {
      var d = id.data;
      for (var i = 0, p = 0; i < rgba.length; i++, p += 4) {
        var v = rgba[i];
        d[p] = v; d[p + 1] = v; d[p + 2] = v; d[p + 3] = 255;
      }
    } else {
      id.data.set(rgba);
    }
    ctx.putImageData(id, 0, 0);
    return c;
  }

  /** 水平镜像一张画布（扫描件反放 / 背面透印用） */
  function flipX(c) {
    var n = document.createElement('canvas');
    n.width = c.width; n.height = c.height;
    var x = n.getContext('2d', { willReadFrequently: true });
    x.translate(c.width, 0);
    x.scale(-1, 1);
    x.drawImage(c, 0, 0);
    return n;
  }

  /**
   * ROI 收紧：模型/默认给的框只做"粗定位"，真正交给 classic 的框按墨迹外接框重算。
   * 收益有两处：
   *   1) 长边超过 1600px 的框会把 2 倍超采样打回 1 倍（细笔画直接掉档）——收紧后多数能回到 2 倍；
   *   2) 纸色估计 / 找圆 / 去杂阈值都按面积算，框里全是空白纸会让这些估计发飘。
   * 只有"明显变小"才真的裁（否则多一次重采样反而更糊）。
   */
  function refineUnit(src, u) {
    if (!S.roiRefine || !window.SealRoi) return u;
    // 找墨迹框不必用原分辨率：整页 4000px 时全分辨率扫一遍又慢又占内存，
    // 缩到长边 1200 找框、再按比例放大回去（框本身有 5% 留白，±2px 误差无所谓）。
    var k = Math.min(1, 1200 / Math.max(u.w, u.h));
    var cw = Math.max(1, Math.round(u.w * k)), chh = Math.max(1, Math.round(u.h * k));
    var cv = document.createElement('canvas');
    cv.width = cw; cv.height = chh;
    var cx2 = cv.getContext('2d', { willReadFrequently: true });
    cx2.imageSmoothingQuality = 'high';
    cx2.drawImage(src, u.x, u.y, u.w, u.h, 0, 0, cw, chh);
    var id = cx2.getImageData(0, 0, cw, chh);
    // 已经是透明 PNG（本身即抠图结果）：原样保留，不做 ROI 收紧。
    // 透明背景会让纸色/墨迹外接框估计失准，一旦收紧裁框就可能把边缘淡笔画切掉
    // （实测发票专用章右侧淡环被裁）——而且这条路径本来就走 passthrough，无需再定位。
    var _dd = id.data, _tot = cw * chh, _tn = 0;
    for (var _q = 0; _q < _tot; _q++) { if (_dd[_q * 4 + 3] < 250) _tn++; }
    if (_tn > _tot * 0.02) return u;
    var roi = window.SealRoi.findRoi(id, { padPct: 0.05 });
    if (!roi || !window.SealRoi.worthCropping(id, roi, { minShrink: 0.85 })) return u;
    var bx = u.x + Math.round(roi.x / k), by = u.y + Math.round(roi.y / k);
    var bw = Math.round(roi.w / k), bh = Math.round(roi.h / k);
    // 夹回原框内，别因为缩放把框挪出图外
    bx = Math.max(u.x, Math.min(bx, u.x + u.w - 1));
    by = Math.max(u.y, Math.min(by, u.y + u.h - 1));
    bw = Math.min(bw, u.x + u.w - bx);
    bh = Math.min(bh, u.y + u.h - by);
    if (bw < 32 || bh < 32) return u;
    return { x: bx, y: by, w: bw, h: bh, refined: true };
  }

  /**
   * 一页多章：一个框里如果有 2 枚以上章（模型把相邻章并成一片、或者整页兜底跑），
   * 按彩色墨迹连通块拆成多个框。判定不了就原样返回，绝不硬拆。
   */
  function splitUnit(src, u) {
    if (!S.splitMulti || !window.SealRoi || !window.SealRoi.splitInk) return [u];
    if (Math.max(u.w, u.h) < 360) return [u];
    var k = Math.min(1, 1100 / Math.max(u.w, u.h));
    var cw = Math.max(1, Math.round(u.w * k)), chh = Math.max(1, Math.round(u.h * k));
    var cv = document.createElement('canvas');
    cv.width = cw; cv.height = chh;
    var cx3 = cv.getContext('2d', { willReadFrequently: true });
    cx3.imageSmoothingQuality = 'high';
    cx3.drawImage(src, u.x, u.y, u.w, u.h, 0, 0, cw, chh);
    var id = cx3.getImageData(0, 0, cw, chh);
    var groups = window.SealRoi.splitInk(id, { maxGroups: 24 });
    if (groups.length < 2) return [u];
    return groups.map(function (g) {
      var bx = u.x + Math.round(g.x / k), by = u.y + Math.round(g.y / k);
      var bw = Math.round(g.w / k), bh = Math.round(g.h / k);
      bx = Math.max(u.x, Math.min(bx, u.x + u.w - 1));
      by = Math.max(u.y, Math.min(by, u.y + u.h - 1));
      bw = Math.min(bw, u.x + u.w - bx);
      bh = Math.min(bh, u.y + u.h - by);
      return { x: bx, y: by, w: bw, h: bh, split: true };
    }).filter(function (b) { return b.w >= 48 && b.h >= 48; });
  }

  /** 透明 PNG 原样输出：复制输入的颜色与 alpha，不做任何抠图 / 裁剪 / 清场。
   *  放在 UI 层兜底，彻底避免旧版引擎或浏览器差异把贴边的淡笔画切掉、削细。 */
  function passthroughId(id, w, h) {
    var n = w * h, src = id.data;
    var rgba = new Uint8ClampedArray(n * 4);
    var alpha = new Uint8ClampedArray(n);
    var alphaF = new Float32Array(n);
    var ink = 0;
    for (var i = 0; i < n; i++) {
      var p = i * 4, a = src[p + 3];
      rgba[p] = src[p]; rgba[p + 1] = src[p + 1]; rgba[p + 2] = src[p + 2]; rgba[p + 3] = a;
      alpha[i] = a; alphaF[i] = a / 255;
      if (a > 128) ink++;
    }
    return { rgba: rgba, alpha: alpha, alphaFloat: alphaF, stats: { mode: 'passthrough', passthrough: true, inkRatio: ink / n, kept: ink, removed: 0, holes: 0 } };
  }

  /* ---------------- 经典引擎 Worker：把重活挪出主线程，大图处理时界面不冻 ---------------- */
  // 引擎版本号：从 index.html 里 classic.js 的 ?v= 读取，用来给 Worker 也带上同样的版本。
  // 否则 Worker 里 importScripts('classic.js') 不带版本 → 浏览器缓存旧引擎，
  // 主线程换了新代码、真正干活的 Worker 却还在跑旧 classic.js（改了不生效）。
  var ENGINE_VER = (function () {
    try {
      var ss = document.getElementsByTagName('script');
      for (var i = 0; i < ss.length; i++) {
        var src = ss[i].src || '';
        if (src.indexOf('classic.js') >= 0) {
          var m = src.match(/[?&]v=([^&]+)/);
          if (m) return m[1];
        }
      }
    } catch (e) {}
    return '';
  })();

  var SealWorker = (function () {
    var wk = null, seq = 0, pending = {}, broken = false, depth = 0;
    function refreshCancel() { if (el.busyCancel) el.busyCancel.hidden = depth > 0 ? false : true; }
    function ensure() {
      if (broken) return null;
      if (wk) return wk;
      try { wk = new Worker('js/work.js' + (ENGINE_VER ? ('?v=' + ENGINE_VER) : '')); } catch (e) { broken = true; return null; }
      wk.onmessage = function (e) {
        var m = e.data, cb = pending[m.id];
        if (!cb) return;
        delete pending[m.id];
        depth = Math.max(0, depth - 1); refreshCancel();
        if (m.error) cb.rej(new Error(m.error));
        else cb.res({ rgba: new Uint8ClampedArray(m.rgba), alpha: new Uint8ClampedArray(m.alpha), stats: m.stats });
      };
      wk.onerror = function () {   // 加载/运行失败：拒绝挂起，标记不可用（后续自动回退主线程）
        broken = true; wk = null;
        var cbs = Object.keys(pending).map(function (k) { return pending[k]; });
        pending = {}; depth = 0; refreshCancel();
        cbs.forEach(function (cb) { cb.rej(new Error('worker 不可用')); });
      };
      return wk;
    }
    return {
      available: function () { return ensure() !== null; },
      run: function (kind, imgData, opts, alphaFloat) {
        var w2 = ensure();
        if (!w2) return null;
        var id = ++seq;
        return new Promise(function (res, rej) {
          pending[id] = { res: res, rej: rej };
          depth++; refreshCancel();
          var msg = { id: id, kind: kind, w: imgData.width, h: imgData.height, opts: opts, buf: imgData.data };
          if (kind === 'postprocess') msg.abuf = alphaFloat;
          w2.postMessage(msg);
        });
      },
      cancel: function () {
        var cbs = Object.keys(pending).map(function (k) { return pending[k]; });
        if (wk) { try { wk.terminate(); } catch (e) {} wk = null; }
        pending = {}; depth = 0; refreshCancel();
        cbs.forEach(function (cb) { cb.rej(new Error('已取消')); });
      }
    };
  })();

  // 同步回退：Worker 不可用时在主线程直接跑
  function syncEngineRun(kind, imgData, opts, alphaFloat) {
    var res = kind === 'postprocess'
      ? ClassicSeal.postProcess(alphaFloat, imgData, opts)
      : ClassicSeal.extract(imgData, opts);
    return { rgba: res.rgba, alpha: res.alpha, stats: res.stats };
  }
  // 引擎入口：优先 Worker，不可用/出错则回退主线程
  function engineRun(kind, imgData, opts, alphaFloat) {
    var p = SealWorker.available() ? SealWorker.run(kind, imgData, opts, alphaFloat) : null;
    if (!p) return Promise.resolve(syncEngineRun(kind, imgData, opts, alphaFloat));
    return p.then(null, function (e) {
      if (e && e.message === '已取消') throw e;
      return syncEngineRun(kind, imgData, opts, alphaFloat);   // Worker 出错：回退
    });
  }

  /** 核心：对一张源画布跑一遍，返回若干输出（多章时每个章一个）。异步（引擎在 Worker 里） */
  function runOn(src, opts, regions, maskCanvas) {
    var w = src.width, h = src.height;
    var ctx = src.getContext('2d', { willReadFrequently: true });
    var units = [];

    if (S.locate && regions && regions.length) {
      regions.forEach(function (r) {
        var pad = Math.max(r.nw, r.nh) * 0.12;
        var x0 = Math.max(0, (r.nx - pad / 2) * w);
        var y0 = Math.max(0, (r.ny - pad / 2) * h);
        var x1 = Math.min(w, (r.nx + r.nw + pad / 2) * w);
        var y1 = Math.min(h, (r.ny + r.nh + pad / 2) * h);
        units.push({ x: Math.round(x0), y: Math.round(y0), w: Math.round(x1 - x0), h: Math.round(y1 - y0) });
      });
    } else {
      units.push({ x: 0, y: 0, w: w, h: h });
    }

    var t0 = performance.now();
    var outs = [];
    var all = [];
    units.forEach(function (u0) { Array.prototype.push.apply(all, splitUnit(src, refineUnit(src, u0))); });

    function finishUnit(u, res) {
      var cv = toCanvas(res.rgba, u.w, u.h);
      var mk = toCanvas(res.alpha, u.w, u.h);
      outs.push({
        box: u,
        canvas: opts.mirror ? flipX(cv) : cv,
        mask: opts.mirror ? flipX(mk) : mk,
        stats: res.stats
      });
    }

    // 逐块顺序处理（引擎在 Worker 里跑，主线程只做 canvas 组装）
    return all.reduce(function (p, u) {
      return p.then(function () {
        var id = ctx.getImageData(u.x, u.y, u.w, u.h);
        // 本身是透明 PNG（已抠好的结果）：主线程原样输出，不经过任何抠图，
        // 避免旧版引擎/浏览器差异把贴边淡笔画切掉或削细（实测右侧淡环会被削）。
        var _pd = id.data, _pn = u.w * u.h, _pt = 0, _pthr = Math.max(1, Math.round(_pn * 0.02));
        for (var _pi = 0; _pi < _pn; _pi++) { if (_pd[_pi * 4 + 3] < 250) { _pt++; if (_pt > _pthr) break; } }
        if (_pt > _pthr) { finishUnit(u, passthroughId(id, u.w, u.h)); return; }
        if (S.engine === 'ai' && maskCanvas) {
          // 实验：模型 mask 直接当 alpha，再套同一套后处理
          var mc = document.createElement('canvas');
          mc.width = u.w; mc.height = u.h;
          var mctx = mc.getContext('2d', { willReadFrequently: true });
          var mm = maskCanvas.width / w;
          mctx.drawImage(maskCanvas, u.x * mm, u.y * mm, u.w * mm, u.h * mm, 0, 0, u.w, u.h);
          var mdata = mctx.getImageData(0, 0, u.w, u.h).data;
          var alpha = new Float32Array(u.w * u.h);
          // SealNet 的 alpha 天生比经典判决"胖一圈"（低分辨率重建 + 边缘软），
          // 直接当蒙版会得到粗环、糊编号。拉一次对比度把软边收紧，实测 IoU 也略升。
          for (var i = 0; i < alpha.length; i++) {
            var a0 = (mdata[i * 4] / 255 - 0.28) / 0.62;
            alpha[i] = a0 < 0 ? 0 : a0 > 1 ? 1 : a0;
          }
          return engineRun('postprocess', id, opts, alpha).then(function (res) { finishUnit(u, res); });
        }
        return engineRun('extract', id, opts).then(function (res) { finishUnit(u, res); });
      });
    }, Promise.resolve()).then(function () {
      return { outs: outs, ms: Math.round(performance.now() - t0), size: { w: w, h: h } };
    });
  }

  /** 预览 + 编辑用的处理（预览分辨率） */
  function processActive() {
    var it = activeItem();
    if (!it) return;
    // 正在算的时候又拖了滑块/切了预设：记下来，算完再补一次，
    // 不然最后一次改动会丢（滑块拖到底，预览却停在前一格）。
    if (S.busy) { S.pending = true; return; }
    S.pending = false;
    S.busy = true;
    busyOn(it.preview ? '重新计算…' : '读取图片…');
    // 每一阶段前都让出一帧，保证 loading 文案真的画出来再进同步计算
    paintYield().then(function () {
      return loadItem(it);
    }).then(function () {
      it.opts = Object.assign({}, S.opts);   // 这张图记住自己那套参数
      var need = (S.locate || S.engine === 'ai');
      busyText(need ? '识别印章区域…' : '抠图中…');
      return paintYield().then(function () { return need ? ensureRegions(it) : null; });
    }).then(function () {
      var opts = S.opts;
      if (S.smartfix) {
        var sp = planFor(it);
        if (sp) {
          opts = Object.assign({}, BASE_OPTS, sp.opts);
          it.opts = Object.assign({}, opts); it.plan = sp;
          S.opts = opts; S.preset = 'smartfix';
          syncControls();
          showAutoHint('智能修复：' + sp.reason + ' → ' + routeLabel(sp.route), false);
        }
      } else if (S.autoPreset && !S.presetManual) {
        var rec = recommendFor(it);
        if (rec) {
          opts = optsForPreset(rec.key, S.opts.colorMode);
          it.rec = rec;
          it.opts = Object.assign({}, opts);
          S.opts = opts; S.preset = rec.key; S.rec = rec;
          syncControls();
          showAutoHint('识别为' + recTypeLabel(rec) + ' · 已自动用【' + rec.label + '】', false);
        }
      } else if (S.presetManual) {
        showAutoHint('已用【' + presetLabel(S.preset) + '】（你手动选的）', true);
      }
      busyText('抠图中…' + bigHint(it));
      // 让浏览器先把「抠图中…」画出来，再进同步计算
      return paintYield().then(function () { return opts; });
    }).then(function (opts) {
      return runOn(it.srcPreview, opts, it.regions, it.maskCanvas).then(function (r) {
      it.preview = r;
      it.fixRgba = null; it.fixBox = null; it.fixStats = null;   // 参数变了，作废旧的样章修复结果
      // 明确的"颜色档"在这张图上找不到对应墨迹时，classic 会退回自动判别；
      // 这里只提示一次，避免用户以为点坏了（以前这种情况输出全透明空白，没有任何反馈）。
      var st0 = r.outs.length ? r.outs[0].stats : null;
      if (st0 && st0.modeFallback && it.fbHint !== st0.modeFallback) {
        it.fbHint = st0.modeFallback;
        var nm = st0.modeFallback === 'blue' ? '蓝色' : '红色';
        var to = st0.modeFallbackTo === 'blue' ? '蓝色' : '红色';
        toast('这张图没有' + nm + '墨迹，已按' + to + '输出', 'err');
      }
      if (st0 && st0.inkRatio < 0.0005) toast('没有检出墨迹：换「自动匹配」或调高灵敏度', 'err');
      busyText('渲染预览…');
      it.display = buildDisplay(it.srcPreview, r);
      it.compDirty = true;
      it.status = 'done';
      renderThumbs();
      render();
      if (S.preset === 'solid') applySolidAuto(it);   // 保真实心章：处理完自动上印色+补小孔
      el.perfText.textContent = '处理 ' + r.ms + ' ms' + (it.segMs ? ' · 模型 ' + it.segMs + ' ms' : '') +
        (it.rec ? ' · 推荐 ' + it.rec.label : '');
      say('完成 · 检出 ' + r.outs.length + ' 个印章区域' + (it.rec ? '（推荐：' + it.rec.label + '）' : ''));
      });
    }).catch(function (e) {
      console.error(e);
      toast(e.message || String(e), 'err');
      say('出错：' + (e.message || e));
    }).then(function () {
      S.busy = false;
      busyOff();
      if (S.pending) { S.pending = false; processActive(); }
    });
  }

  function buildDisplay(src, r) {
    var c = document.createElement('canvas');
    c.width = src.width; c.height = src.height;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    r.outs.forEach(function (o) {
      ctx.drawImage(o.canvas, o.box.x, o.box.y);
    });
    return c;
  }

  /* ---------------- 手绘补笔 / 橡皮擦（结果图层） ----------------
   * 笔迹存成「相对整张图的归一化坐标」+ 归一化笔头半径，
   * 预览（预览分辨率）和导出（原图分辨率）都按同一套笔迹重放，
   * 所以导出的 PNG 上补的笔画、擦掉的杂边一定和屏幕上看到的一致。
   */

  function inkColor(it) {
    return (it && it.opts && it.opts.sealColor) || S.opts.sealColor || '#cf0f1c';
  }

  /* 这枚章自己的墨色：从它当前结果画布采样（按 alpha 加权平均），蓝章得蓝、红章得红、原色章得原色。
     拿不到就退回它保存的印色 / 面板印色。用于"补色/补空洞/实心化/填充"默认取色。 */
  function sealInkColor(it) {
    var src = composeDisplay(it) || (it && it.display);
    var fb = (it && it.opts && it.opts.sealColor) || S.opts.sealColor || '#cf0f1c';
    if (!src) return fb;
    var W = 64, H = 64;
    var cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    var cx = cv.getContext('2d', { willReadFrequently: true });
    try { cx.drawImage(src, 0, 0, W, H); } catch (e) { return fb; }
    var d = cx.getImageData(0, 0, W, H).data;
    var r = 0, g = 0, b = 0, ws = 0;
    for (var i = 0; i < d.length; i += 4) {
      var a = d[i + 3]; if (a < 128) continue;
      var w = a / 255; r += d[i] * w; g += d[i + 1] * w; b += d[i + 2] * w; ws += w;
    }
    if (ws < 1) return fb;
    r = Math.round(r / ws); g = Math.round(g / ws); b = Math.round(b / ws);
    return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
  }

  /* 填充/补空洞/实心化实际使用的颜色：用户手动选过色就用用户色，否则用这枚章自身的墨色。 */
  function fillColorFor(it) {
    if (S.fillUser && el && el.fillColor && el.fillColor.value) return el.fillColor.value;
    return sealInkColor(it);
  }

  /** 把笔迹重放到一张画布上：W/H 是这张画布对应的「整张图」尺寸，ox/oy 是它的裁剪偏移 */
  function applyEdits(cv, edits, W, H, ox, oy, color) {
    if (!cv || !edits || !edits.length) return cv;
    var ctx = cv.getContext('2d', { willReadFrequently: true });
    var m = Math.min(W, H);
    edits.forEach(function (s) {
      var erase = s.tool === 'eraser';
      var r = Math.max(0.7, s.r * m);
      var pts = s.pts || [];
      if (!pts.length) return;
      ctx.save();
      ctx.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
      ctx.globalAlpha = 1;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = r * 2;
      ctx.strokeStyle = erase ? '#000' : color;
      ctx.fillStyle = ctx.strokeStyle;
      if (pts.length === 1) {
        ctx.beginPath();
        ctx.arc(pts[0][0] * W - ox, pts[0][1] * H - oy, r, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(pts[0][0] * W - ox, pts[0][1] * H - oy);
        for (var i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0] * W - ox, pts[i][1] * H - oy);
        ctx.stroke();
      }
      ctx.restore();
    });
    return cv;
  }

  /** 显示用的合成图：原结果 + 笔迹（没笔迹就直接返回原图，不浪费一张画布） */
  function composeDisplay(it) {
    if (!it || !it.display) return null;
    if (!itHasEdits(it)) return it.display;
    if (!it.comp || it.compDirty) {
      var c = document.createElement('canvas');
      c.width = it.display.width;
      c.height = it.display.height;
      var ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(it.display, 0, 0);
      // 先铺填充色，再叠笔迹：这样橡皮擦能擦掉填过的颜色（笔迹在填充之上）
      applyFills(c, it.fills, c.width, c.height, 0, 0);
      // 笔迹直接作用在结果画布上：画笔补墨、橡皮 destination-out 擦掉结果的墨。
      // （旧版先把笔迹画在空图层上，橡皮擦的是空图层 → 预览里擦不掉；导出本来就作用在结果上。）
      // 每枚章的框外画的笔迹不该显示，用 clip 挡住。
      var outs = (it.preview && it.preview.outs) || [];
      ctx.save();
      if (outs.length) {
        ctx.beginPath();
        outs.forEach(function (o) { ctx.rect(o.box.x, o.box.y, o.box.w, o.box.h); });
        ctx.clip();
      }
      applyEdits(c, it.edits, c.width, c.height, 0, 0, inkColor(it));
      ctx.restore();
      it.comp = c;
      it.compDirty = false;
    }
    return it.comp;
  }

  function markDirty(it) {
    if (it) it.compDirty = true;
  }

  /* ---------------- 选区 + 填充（PS 式选取） ----------------
   * 选区存成"归一化蒙版" it.sel.cv（长边 ≤ MASK_MAX）：矩形/套索/魔棒都往它上面画，
   * 支持加选(Shift) / 减选(Alt)。填充/擦除记成 it.fills（含蒙版快照 + 颜色 + 强度），
   * 预览与导出都按同一套蒙版重放 —— 所见即所得。蒙版坐标 = 整图(长宽比同 srcFull)归一化坐标。
   */
  var MASK_MAX = 720;
  var updateSelBarFn = null;   // 由 init 赋值，render 每帧调用同步选区条显隐

  function maskDim(it) {
    var big = (it && it.srcFull) || (it && it.display);
    if (!big) return { w: 512, h: 512 };
    var k = Math.min(1, MASK_MAX / Math.max(big.width, big.height));
    return { w: Math.max(1, Math.round(big.width * k)), h: Math.max(1, Math.round(big.height * k)) };
  }

  function ensureSel(it) {
    if (it.sel) return it.sel;
    var d = maskDim(it);
    var cv = document.createElement('canvas'); cv.width = d.w; cv.height = d.h;
    it.sel = { cv: cv, edge: null, active: false };
    return it.sel;
  }

  function selRecomputeActive(it) {
    var s = it.sel; if (!s) return false;
    var w = s.cv.width, h = s.cv.height;
    var d = s.cv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    for (var i = 3; i < d.length; i += 4) { if (d[i] > 100) { s.active = true; return true; } }
    s.active = false; return false;
  }

  function selEdge(it) {
    var s = it.sel; if (!s) return null;
    if (s.edge) return s.edge;
    var cv = s.cv, w = cv.width, h = cv.height;
    var src = cv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    var ed = document.createElement('canvas'); ed.width = w; ed.height = h;
    var ectx = ed.getContext('2d', { willReadFrequently: true });
    var out = ectx.createImageData(w, h), od = out.data;
    function on(x, y) { if (x < 0 || y < 0 || x >= w || y >= h) return false; return src[(y * w + x) * 4 + 3] > 100; }
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      if (!on(x, y)) continue;
      if (!on(x - 1, y) || !on(x + 1, y) || !on(x, y - 1) || !on(x, y + 1)) {
        var i = (y * w + x) * 4; od[i] = 255; od[i + 1] = 255; od[i + 2] = 255; od[i + 3] = 255;
      }
    }
    ectx.putImageData(out, 0, 0);
    s.edge = ed;
    return ed;
  }

  /* 把 drawFn(ctx,mw,mh) 画进选区蒙版；mode = new|add|sub */
  function selStamp(it, mode, drawFn) {
    var s = ensureSel(it);
    var ctx = s.cv.getContext('2d', { willReadFrequently: true });
    ctx.save();
    if (mode === 'new') ctx.clearRect(0, 0, s.cv.width, s.cv.height);
    ctx.globalCompositeOperation = (mode === 'sub') ? 'destination-out' : 'source-over';
    ctx.fillStyle = '#fff'; ctx.strokeStyle = '#fff';
    drawFn(ctx, s.cv.width, s.cv.height);
    ctx.restore();
    s.edge = null;
    selRecomputeActive(it);
  }

  function selClear(it) {
    if (!it.sel) return;
    it.sel.cv.getContext('2d', { willReadFrequently: true }).clearRect(0, 0, it.sel.cv.width, it.sel.cv.height);
    it.sel.edge = null; it.sel.active = false;
  }

  function selInvert(it) {
    var s = ensureSel(it);
    var w = s.cv.width, h = s.cv.height, ctx = s.cv.getContext('2d', { willReadFrequently: true });
    var img = ctx.getImageData(0, 0, w, h), d = img.data;
    for (var i = 0; i < d.length; i += 4) {
      if (d[i + 3] > 100) { d[i + 3] = 0; }
      else { d[i] = 255; d[i + 1] = 255; d[i + 2] = 255; d[i + 3] = 255; }
    }
    ctx.putImageData(img, 0, 0);
    s.edge = null; selRecomputeActive(it);
  }

  function selAll(it) {
    var s = ensureSel(it);
    var ctx = s.cv.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, s.cv.width, s.cv.height);
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, s.cv.width, s.cv.height);
    s.edge = null; s.active = true;
  }

  /* 魔棒：从点击处按颜色相似泛洪 */
  function wandSelect(it, nx, ny, mode, tol) {
    var s = ensureSel(it);
    var mw = s.cv.width, mh = s.cv.height;
    var tmp = document.createElement('canvas'); tmp.width = mw; tmp.height = mh;
    var tx = tmp.getContext('2d', { willReadFrequently: true });
    var disp = composeDisplay(it) || it.display;
    tx.drawImage(disp, 0, 0, mw, mh);
    var D = tx.getImageData(0, 0, mw, mh).data;
    var cx = Math.max(0, Math.min(mw - 1, Math.floor(nx * mw)));
    var cy = Math.max(0, Math.min(mh - 1, Math.floor(ny * mh)));
    var si = (cy * mw + cx) * 4;
    var sr = D[si], sg = D[si + 1], sb = D[si + 2], sa = D[si + 3];
    var t = tol === undefined ? 60 : tol;
    var seen = new Uint8Array(mw * mh);
    var reg = document.createElement('canvas'); reg.width = mw; reg.height = mh;
    var rctx = reg.getContext('2d', { willReadFrequently: true });
    var rid = rctx.createImageData(mw, mh), rd = rid.data;
    var stack = [cy * mw + cx];
    seen[cy * mw + cx] = 1;
    function ok(p) {
      var i4 = p * 4;
      if (Math.abs(D[i4] - sr) + Math.abs(D[i4 + 1] - sg) + Math.abs(D[i4 + 2] - sb) > t) return false;
      if (Math.abs(D[i4 + 3] - sa) > 90) return false;
      return true;
    }
    while (stack.length) {
      var p = stack.pop();
      var x = p % mw, y = (p - x) / mw;
      var i4 = p * 4;
      rd[i4] = 255; rd[i4 + 1] = 255; rd[i4 + 2] = 255; rd[i4 + 3] = 255;
      if (x > 0 && !seen[p - 1] && ok(p - 1)) { seen[p - 1] = 1; stack.push(p - 1); }
      if (x < mw - 1 && !seen[p + 1] && ok(p + 1)) { seen[p + 1] = 1; stack.push(p + 1); }
      if (y > 0 && !seen[p - mw] && ok(p - mw)) { seen[p - mw] = 1; stack.push(p - mw); }
      if (y < mh - 1 && !seen[p + mw] && ok(p + mw)) { seen[p + mw] = 1; stack.push(p + mw); }
    }
    rctx.putImageData(rid, 0, 0);
    selStamp(it, mode, function (ctx) { ctx.drawImage(reg, 0, 0); });
  }

  /* 吸管：取结果图上某点的颜色（透明处返回 null） */
  function pickColorAt(it, nx, ny) {
    var disp = composeDisplay(it) || it.display;
    var w = disp.width, h = disp.height;
    var c = document.createElement('canvas'); c.width = 1; c.height = 1;
    var cx = c.getContext('2d', { willReadFrequently: true });
    cx.drawImage(disp, Math.max(0, Math.min(w - 1, Math.floor(nx * w))), Math.max(0, Math.min(h - 1, Math.floor(ny * h))), 1, 1, 0, 0, 1, 1);
    var d = cx.getImageData(0, 0, 1, 1).data;
    if (d[3] < 8) return null;
    return '#' + [d[0], d[1], d[2]].map(function (v) { return ('0' + v.toString(16)).slice(-2); }).join('');
  }

  /* 把填充/擦除重放到画布（与笔迹同一套归一化坐标约定：W/H + ox/oy 裁剪偏移） */
  function applyFills(cv, fills, W, H, ox, oy) {
    if (!cv || !fills || !fills.length) return cv;
    var ctx = cv.getContext('2d', { willReadFrequently: true });
    fills.forEach(function (f) {
      if (!f || !f.mask) return;
      ctx.save();
      if (f.mode === 'erase') {
        var e = document.createElement('canvas'); e.width = W; e.height = H;
        e.getContext('2d', { willReadFrequently: true }).drawImage(f.mask, 0, 0, W, H);
        ctx.globalCompositeOperation = 'destination-out';
        ctx.globalAlpha = f.alpha === undefined ? 1 : f.alpha;
        ctx.drawImage(e, -ox, -oy);
      } else {
        var lc = document.createElement('canvas'); lc.width = W; lc.height = H;
        var lx = lc.getContext('2d', { willReadFrequently: true });
        lx.drawImage(f.mask, 0, 0, W, H);
        lx.globalCompositeOperation = 'source-in';
        lx.fillStyle = f.color || '#cf0f1c';
        lx.globalAlpha = f.alpha === undefined ? 1 : f.alpha;
        lx.fillRect(0, 0, W, H);
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        ctx.drawImage(lc, -ox, -oy);
      }
      ctx.restore();
    });
    return cv;
  }

  function itHasEdits(it) {
    return !!((it.edits && it.edits.length) || (it.fills && it.fills.length));
  }

  /* 把当前选区的快照作为一次填充/擦除压进 it.fills（预览与导出同一套重放） */
  function fillSelection(it, color, alpha, mode) {
    var s = it.sel;
    if (!s || !s.active) return false;
    var snap = document.createElement('canvas');
    snap.width = s.cv.width; snap.height = s.cv.height;
    snap.getContext('2d', { willReadFrequently: true }).drawImage(s.cv, 0, 0);
    it.fills = it.fills || [];
    it.fills.push({ mask: snap, color: color, alpha: alpha === undefined ? 1 : alpha, mode: mode === 'erase' ? 'erase' : 'fill', seq: it.opSeq = (it.opSeq || 0) + 1 });
    markDirty(it);
    return true;
  }

  /* 一键自动填色：按结果图 alpha 自动圈出印章墨迹（圈/字/星）→ 整章填成所选颜色。
     返回被选中的像素数（0 表示没找到墨）。thr 默认 48/255。 */
  function autoFillInk(it, color, alpha, thr) {
    var disp = composeDisplay(it) || it.display;
    if (!disp) return 0;
    var s = ensureSel(it);
    var mw = s.cv.width, mh = s.cv.height;
    var tmp = document.createElement('canvas'); tmp.width = mw; tmp.height = mh;
    tmp.getContext('2d', { willReadFrequently: true }).drawImage(disp, 0, 0, mw, mh);
    var D = tmp.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, mw, mh).data;
    var T = thr === undefined ? 48 : thr;
    var reg = document.createElement('canvas'); reg.width = mw; reg.height = mh;
    var rx = reg.getContext('2d', { willReadFrequently: true });
    var id = rx.createImageData(mw, mh), rd = id.data;
    var n = 0;
    for (var i = 0; i < D.length; i += 4) {
      if (D[i + 3] > T) { rd[i] = 255; rd[i + 1] = 255; rd[i + 2] = 255; rd[i + 3] = 255; n++; }
    }
    if (!n) return 0;
    rx.putImageData(id, 0, 0);
    selStamp(it, 'new', function (ctx) { ctx.drawImage(reg, 0, 0); });
    fillSelection(it, color, alpha === undefined ? 1 : alpha, 'fill');
    return n;
  }

  /* 一键补空洞：自动识别整章墨迹，把墨迹内部被墨包围的"小空洞/缺口"填成所选颜色。
     只补不与图形外部连通的透明区域、且面积小的；圈内大背景与应有的镂空保留。
     返回补上的像素数（0 表示没找到可补的小空洞）。 */
  /* 形态学一遍：erode=false 膨胀 / erode=true 腐蚀（方形结构元，半径 R） */
  function morphPass(src, mw, mh, R, erode) {
    var out = new Uint8Array(mw * mh);
    for (var y = 0; y < mh; y++) {
      for (var x = 0; x < mw; x++) {
        var v = erode ? 1 : 0;
        for (var yy = y - R; yy <= y + R; yy++) {
          if (yy < 0 || yy >= mh) { if (erode) v = 0; continue; }
          var row = yy * mw;
          for (var xx = x - R; xx <= x + R; xx++) {
            if (xx < 0 || xx >= mw) { if (erode) v = 0; continue; }
            if (erode) { if (!src[row + xx]) { v = 0; break; } }
            else if (src[row + xx]) { v = 1; break; }
          }
          if (erode && !v) break;
        }
        out[y * mw + x] = v;
      }
    }
    return out;
  }

  /* 一键补空洞：把墨迹内部"被墨四面包围、面积很小"的针孔/细缝填实（按连通块，不做形态学膨胀）。
     外轮廓、字间大空隙、章心星缝、章内大背景都保留；可反复点，逐次补掉残留的更小可见孔。
     返回补上的像素数（0 表示没找到可补的孔）。 */
  function autoFillHoles(it, color, alpha, R, thr) {
    var disp = composeDisplay(it) || it.display;
    if (!disp) return 0;
    var s = ensureSel(it);
    var mw = s.cv.width, mh = s.cv.height, n = mw * mh;
    var tmp = document.createElement('canvas'); tmp.width = mw; tmp.height = mh;
    tmp.getContext('2d', { willReadFrequently: true }).drawImage(disp, 0, 0, mw, mh);
    var D = tmp.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, mw, mh).data;
    var T = thr === undefined ? 48 : thr;
    var ink = new Uint8Array(n);
    for (var i = 0, j = 0; i < n; i++, j += 4) ink[i] = D[j + 3] > T ? 1 : 0;
    // 智能补空洞：只填"被墨包围、且面积很小"的透明块（真针孔/纸纤维洞），**绝不膨胀**——
    // 旧版用形态学闭运算（膨胀→腐蚀），在低分辨率预览下会把密排汉字相邻笔画并成一团（实测整段字糊掉），
    // 且对环上开着的缺口也补不上。这里按连通块判定：不触画布边缘(=被墨四面包围) 且 面积≤阈值 才补；
    // 外轮廓、字与字之间的大空隙、章心星缝、章内大背景都保留。可反复点，每次把仍残留的小孔再补一遍。
    var maxHole = R === undefined ? Math.max(8, Math.min(180, Math.round(Math.min(mw, mh) * 0.10))) : R;
    var hlb = new Int32Array(n), hstk = new Int32Array(n);
    var hArea = [0], hBorder = [false]; var hcc = 0;
    for (var hs = 0; hs < n; hs++) {
      if (ink[hs] || hlb[hs]) continue;
      hcc++; var hsp = 0; hstk[hsp++] = hs; hlb[hs] = hcc; var hsum = 0, hbd = false;
      while (hsp > 0) {
        var hq = hstk[--hsp]; hsum++;
        var hy = (hq / mw) | 0, hx = hq - hy * mw;
        if (hx === 0 || hy === 0 || hx === mw - 1 || hy === mh - 1) hbd = true;
        for (var hdy = -1; hdy <= 1; hdy++) { var hny = hy + hdy; if (hny < 0 || hny >= mh) continue;
          for (var hdx = -1; hdx <= 1; hdx++) {
            if (!hdx && !hdy) continue; var hnx = hx + hdx; if (hnx < 0 || hnx >= mw) continue;
            var hnq = hny * mw + hnx; if (!ink[hnq] && !hlb[hnq]) { hlb[hnq] = hcc; hstk[hsp++] = hnq; }
          } }
      }
      hArea.push(hsum); hBorder.push(hbd);
    }
    var hFill = new Uint8Array(hcc + 1);
    for (var hc = 1; hc <= hcc; hc++) if (!hBorder[hc] && hArea[hc] <= maxHole) hFill[hc] = 1;
    var reg = document.createElement('canvas'); reg.width = mw; reg.height = mh;
    var rx = reg.getContext('2d', { willReadFrequently: true });
    var id = rx.createImageData(mw, mh), rd = id.data;
    var filled = 0;
    for (var p = 0; p < n; p++) {
      if (hFill[hlb[p]]) { var o = p * 4; rd[o] = 255; rd[o + 1] = 255; rd[o + 2] = 255; rd[o + 3] = 255; filled++; }
    }
    if (!filled) return 0;
    rx.putImageData(id, 0, 0);
    selStamp(it, 'new', function (ctx) { ctx.drawImage(reg, 0, 0); });
    fillSelection(it, color, alpha === undefined ? 1 : alpha, 'fill');
    return filled;
  }

  /* 一键实心化：把"淡/稀的印泥"也并入实心纯色——低阈值(默认 0.14)把半透明笔触也算作墨，
     再把笔画内部被包围的小孔(≤阈值面积)一并补实，最后整片填成纯色不透明。
     发生在保真结果之上，几何不变（不改字形），只是把"印泥质感"抹成"电子章实心纯色"。
     返回选中并实心化的像素数（0 表示没找到墨）。 */
  function solidifyInk(it, color, thr, maxHole) {
    var disp = composeDisplay(it) || it.display;
    if (!disp) return 0;
    var s = ensureSel(it);
    var mw = s.cv.width, mh = s.cv.height, n = mw * mh;
    var tmp = document.createElement('canvas'); tmp.width = mw; tmp.height = mh;
    tmp.getContext('2d', { willReadFrequently: true }).drawImage(disp, 0, 0, mw, mh);
    var D = tmp.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, mw, mh).data;
    var T = thr === undefined ? 36 : thr;   // ≈0.14*255：把淡印泥也并入实心（低于此视为背景）
    var ink = new Uint8Array(n), any = 0;
    for (var i = 0, j = 0; i < n; i++, j += 4) { if (D[j + 3] > T) { ink[i] = 1; any++; } }
    if (!any) return 0;
    var mh2 = maxHole === undefined ? Math.max(24, Math.min(400, Math.round(Math.min(mw, mh) * 0.15))) : maxHole;
    // 标背景块，填"不触边且面积≤mh2"的孔（补掉笔画里的针孔/纸纤维洞）
    var labels = new Int32Array(n), stack = new Int32Array(n);
    var area = [0], bord = [false]; var cur = 0;
    for (var si = 0; si < n; si++) {
      if (ink[si] || labels[si]) continue;
      cur++; var sp = 0; stack[sp++] = si; labels[si] = cur; var a = 0, bd = false;
      while (sp > 0) {
        var p = stack[--sp]; a++; var y = (p / mw) | 0, x = p - y * mw;
        if (x === 0 || y === 0 || x === mw - 1 || y === mh - 1) bd = true;
        for (var dy = -1; dy <= 1; dy++) { var ny = y + dy; if (ny < 0 || ny >= mh) continue;
          for (var dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue; var nx = x + dx; if (nx < 0 || nx >= mw) continue;
            var q = ny * mw + nx; if (!ink[q] && !labels[q]) { labels[q] = cur; stack[sp++] = q; }
          } }
      }
      area.push(a); bord.push(bd);
    }
    var fc = new Uint8Array(cur + 1);
    for (var c = 1; c <= cur; c++) if (!bord[c] && area[c] <= mh2) fc[c] = 1;
    var reg = document.createElement('canvas'); reg.width = mw; reg.height = mh;
    var rx = reg.getContext('2d', { willReadFrequently: true });
    var id = rx.createImageData(mw, mh), rd = id.data;
    var nsel = 0;
    for (var k = 0; k < n; k++) {
      if (ink[k] || fc[labels[k]]) { var o = k * 4; rd[o] = 255; rd[o + 1] = 255; rd[o + 2] = 255; rd[o + 3] = 255; nsel++; }
    }
    rx.putImageData(id, 0, 0);
    selStamp(it, 'new', function (ctx) { ctx.drawImage(reg, 0, 0); });
    fillSelection(it, color, 1, 'fill');
    return nsel;
  }

  /* 保真实心章：清掉手动涂改，直接采用引擎「保真提实 + 统一印色」的结果。
     经验：在预览分辨率下自动补孔会把缩放后的蒙版叠成淡红网点/气泡，反而更乱，
     所以这里不再自动补孔（用户真要补孔，手动点「补空洞」在屏幕上所见即所得）。 */
  function applySolidAuto(it) {
    if (!it || !it.display) return;
    it.edits = []; it.fills = []; it.compDirty = true;
    selClear(it);
    markDirty(it);
    render();
    if (updateSelBarFn) updateSelBarFn();
  }

  /* 选区叠加层：蓝色半透明罩 + 白色描边 + 拖拽中的虚线框 */
  function drawSelOverlay(ctx, it, dx, dy, dw, dh) {
    var s = it.sel;
    if (s && s.active) {
      var tint = document.createElement('canvas'); tint.width = s.cv.width; tint.height = s.cv.height;
      var tctx = tint.getContext('2d', { willReadFrequently: true });
      tctx.drawImage(s.cv, 0, 0);
      tctx.globalCompositeOperation = 'source-in';
      tctx.fillStyle = 'rgba(80,150,255,0.30)';
      tctx.fillRect(0, 0, tint.width, tint.height);
      ctx.drawImage(tint, dx, dy, dw, dh);
      var ed = selEdge(it);
      if (ed) { ctx.save(); ctx.imageSmoothingEnabled = false; ctx.drawImage(ed, dx, dy, dw, dh); ctx.restore(); }
    }
    var g = S.selDrag;
    if (g && g.pts && g.pts.length) {
      ctx.save();
      ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,.55)';
      ctx.beginPath();
      if (g.kind === 'rect' && g.pts.length >= 2) {
        var a = g.pts[0], b = g.pts[g.pts.length - 1];
        ctx.rect(dx + Math.min(a[0], b[0]) * dw, dy + Math.min(a[1], b[1]) * dh, Math.abs(b[0] - a[0]) * dw, Math.abs(b[1] - a[1]) * dh);
      } else {
        for (var i = 0; i < g.pts.length; i++) { var px = dx + g.pts[i][0] * dw, py = dy + g.pts[i][1] * dh; if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py); }
        if (g.kind === 'lasso') ctx.closePath();
      }
      ctx.stroke();
      ctx.lineWidth = 1.4; ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.setLineDash([5, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }
  }



  /* ---------------- 预览渲染 ---------------- */

  var MM40 = 472;   // 40mm 直径 @300dpi —— 电子印章标准尺寸

  var checkerTile = null;
  function checkerPattern(ctx) {
    if (checkerTile) return checkerTile;
    var t = document.createElement('canvas');
    t.width = t.height = 24;
    var tx = t.getContext('2d', { willReadFrequently: true });
    tx.fillStyle = '#ededed'; tx.fillRect(0, 0, 24, 24);
    tx.fillStyle = '#cfcfcf'; tx.fillRect(0, 0, 12, 12); tx.fillRect(12, 12, 12, 12);
    checkerTile = ctx.createPattern(t, 'repeat');
    return checkerTile;
  }
  /** 在图片矩形范围铺"透明棋盘底"（带阴影），图片外保持深色背景 */
  function drawCheckerTile(ctx, x, y, w, h) {
    if (w <= 0 || h <= 0) return;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,.55)';
    ctx.shadowBlur = 22;
    ctx.shadowOffsetY = 6;
    ctx.fillStyle = checkerPattern(ctx);
    ctx.fillRect(x, y, w, h);
    ctx.restore();
    ctx.save();
    ctx.strokeStyle = 'rgba(0,0,0,.18)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    ctx.restore();
  }

  function render() {
    var it = activeItem();
    var cv = el.viewport;
    if (!it || !it.display) { clearStage(); return; }
    el.emptyHint.style.display = 'none';
    el.stageBody.classList.remove('idle');

    var box = el.stageBody.getBoundingClientRect();
    var dpr = window.devicePixelRatio || 1;
    var W = Math.max(1, Math.round(box.width));
    var H = Math.max(1, Math.round(box.height));
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    cv.style.width = W + 'px';
    cv.style.height = H + 'px';

    var ctx = cv.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.scale(dpr, dpr);
    ctx.imageSmoothingQuality = 'high';

    // 实尺预览（WYSIWYG）：工具栏「预览DPI」选了 150/300/600 时，按 40mm×dpi 的实际像素
    // 显示每枚章（与导出设置无关，只用来预览清晰度）。「自适应」时走下面的整图预览。
    if (S.view === 'result' && S.previewDpi !== 'fit' && it.preview && it.preview.outs.length) {
      var outs = it.preview.outs;
      var pdpi = Number(S.previewDpi) || 300;
      var pmm = 40;
      var opx = Math.round(pmm * pdpi / 25.4);
      var padS = 20, gap = 16;
      var cols = Math.max(1, Math.floor((W - padS * 2 + gap) / (opx + gap)));
      cols = Math.min(cols, outs.length);
      var rows = Math.ceil(outs.length / cols);
      var blockW = cols * (opx + gap) - gap;
      var blockH = rows * (opx + gap) - gap;
      var fitv = Math.min(1, (W - padS * 2) / blockW, (H - padS * 2) / blockH);
      if (!isFinite(fitv) || fitv <= 0) fitv = 1;
      var cell = opx * fitv, step = (opx + gap) * fitv;
      var startX = (W - (cols * step - gap * fitv)) / 2;
      var startY = (H - (rows * step - gap * fitv)) / 2;
      var disp = composeDisplay(it);
      outs.forEach(function (o, i) {
        var ox = startX + (i % cols) * step;
        var oy = startY + Math.floor(i / cols) * step;
        drawCheckerTile(ctx, Math.round(ox), Math.round(oy), Math.round(cell), Math.round(cell));
        var maxSide = Math.max(o.box.w, o.box.h) || 1;
        var k = cell / maxSide;
        var dw = o.box.w * k, dh = o.box.h * k;
        ctx.drawImage(disp, o.box.x, o.box.y, o.box.w, o.box.h,
          ox + (cell - dw) / 2, oy + (cell - dh) / 2, dw, dh);
        ctx.strokeStyle = 'rgba(255,90,90,.45)';
        ctx.lineWidth = 1;
        ctx.strokeRect(ox + 0.5, oy + 0.5, cell - 1, cell - 1);
      });

      ctx.fillStyle = 'rgba(255,255,255,.72)';
      ctx.font = '12px system-ui';
      ctx.fillText('实尺预览 · 40mm · ' + opx + '×' + opx + ' px @' + pdpi + 'dpi'
        + (fitv < 1 ? '（已缩放显示）' : '') + (outs.length > 1 ? ' · ' + outs.length + ' 枚' : ''), 12, H - 12);
      el.imgMeta.textContent = '实尺预览 · 40mm · ' + opx + 'px @' + pdpi + 'dpi' + (outs.length > 1 ? ' · ' + outs.length + '枚' : '');
      S.geo = null;
      return;
    }

    var bigW, bigH;
    if (S.view === 'result') { bigW = it.display.width; bigH = it.display.height; }
    else if (S.view === 'source') { bigW = it.srcPreview.width; bigH = it.srcPreview.height; }
    else { bigW = it.display.width; bigH = it.display.height; }

    var ctx = cv.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.scale(dpr, dpr);

    var pad = 16;
    var scale = Math.min((W - pad * 2) / bigW, (H - pad * 2) / bigH);
    if (!isFinite(scale) || scale <= 0) scale = 1;
    // 预览不放大超过原尺寸：小图放大到 400%+ 会撑满预览、右侧超出可视范围被挡，
    // 看起来像"右边被截"。限制 1× 后小图按原尺寸居中、四周留白，整图完整可见。
    if (scale > 1) scale = 1;
    var dw = bigW * scale, dh = bigH * scale;
    var dx = (W - dw) / 2, dy = (H - dh) / 2;

    var src = S.view === 'source' ? it.srcPreview : composeDisplay(it);
    if (S.view === 'result' && !S.compare) drawCheckerTile(ctx, dx, dy, dw, dh);
    ctx.drawImage(src, dx, dy, dw, dh);

    // 选区叠加（结果视图 + 未开对比时）
    if (S.view === 'result' && !S.compare) drawSelOverlay(ctx, it, dx, dy, dw, dh);

    // 记下这一帧的映射，画笔/橡皮要靠它把鼠标位置换算回图片坐标
    S.geo = (S.view === 'result' && !S.compare)
      ? { dx: dx, dy: dy, scale: scale, W: W, H: H, bigW: bigW, bigH: bigH }
      : null;

    if (S.compare && S.view === 'result') {
      // 对齐 seal-extractor：左白底原图、右棋盘格结果，红色分割线 + 圆形拖拽手柄
      var cx = dx + dw * (S.compareX == null ? 0.5 : S.compareX);

      // 整幅铺白 + 原图（左半即原图）
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(dx, dy, dw, dh);
      ctx.drawImage(it.srcPreview, dx, dy, dw, dh);

      // 右半：棋盘格底 + 结果
      ctx.save();
      ctx.beginPath();
      ctx.rect(cx, dy, dx + dw - cx, dh);
      ctx.clip();
      drawCheckerTile(ctx, dx, dy, dw, dh);
      ctx.drawImage(composeDisplay(it), dx, dy, dw, dh);
      ctx.restore();

      // 红色分割线
      ctx.strokeStyle = 'rgba(255,107,98,.9)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx, dy);
      ctx.lineTo(cx, dy + dh);
      ctx.stroke();

      // 圆形手柄（⇄）
      var hy = dy + dh / 2, hr = 16;
      ctx.beginPath();
      ctx.arc(cx, hy, hr, 0, Math.PI * 2);
      ctx.fillStyle = '#3a3a3a';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.9)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.7;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(cx - 7, hy - 3); ctx.lineTo(cx + 6, hy - 3);
      ctx.moveTo(cx + 6, hy - 3); ctx.lineTo(cx + 3, hy - 5.5); ctx.moveTo(cx + 6, hy - 3); ctx.lineTo(cx + 3, hy - 0.5);
      ctx.moveTo(cx + 7, hy + 3); ctx.lineTo(cx - 6, hy + 3);
      ctx.moveTo(cx - 6, hy + 3); ctx.lineTo(cx - 3, hy + 5.5); ctx.moveTo(cx - 6, hy + 3); ctx.lineTo(cx - 3, hy + 0.5);
      ctx.stroke();
      ctx.lineCap = 'butt';

      ctx.fillStyle = 'rgba(255,255,255,.9)';
      ctx.font = '12px system-ui';
      ctx.fillText('原图', dx + 8, dy + 18);
      ctx.fillText('结果', cx + 8, dy + 18);

      S.compareGeo = { dx: dx, dw: dw };
    }

    if (S.view === 'mask') {
      // 蒙版是黑底图，直接画，做一次分幅
      ctx.globalAlpha = 0.9;
      it.preview.outs.forEach(function (o) {
        ctx.drawImage(o.mask, dx + o.box.x * scale, dy + o.box.y * scale, o.box.w * scale, o.box.h * scale);
      });
      ctx.globalAlpha = 1;
    }

    if (S.view === 'result' && it.preview.outs.length > 1) {
      ctx.strokeStyle = 'rgba(255,90,90,.85)';
      ctx.lineWidth = 1.5;
      it.preview.outs.forEach(function (o) {
        ctx.strokeRect(dx + o.box.x * scale, dy + o.box.y * scale, o.box.w * scale, o.box.h * scale);
      });
    }

    el.imgMeta.textContent = fmtSize(it.w, it.h) + ' · ' + Math.round(scale * 100) + '%';
    if (updateSelBarFn) updateSelBarFn();
  }

  /* ---------------- 导出 ---------------- */

  /** 按"物理尺寸(mm) × dpi"算导出边长；outSize=orig 时返回 0（不改像素，只改 pHYs） */
  function outPx() {
    if (S.outSize === 'orig') return 0;
    var mm = S.outSize === '496' ? 42 : 40;
    return Math.round(mm * (Number(S.outDpi) || 300) / 25.4);
  }

  function resizeSquare(canvas, size) {
    var c = document.createElement('canvas');
    c.width = size; c.height = size;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    var k = Math.min(size / canvas.width, size / canvas.height);
    var dw = canvas.width * k, dh = canvas.height * k;
    ctx.drawImage(canvas, (size - dw) / 2, (size - dh) / 2, dw, dh);
    return c;
  }

  function canvasToBlob(canvas, dpi, meta) {
    return new Promise(function (res) {
      canvas.toBlob(function (b) {
        // 浏览器出的 PNG 没有 pHYs，Word/WPS 会按 96dpi 算尺寸（472px 变 125mm）；
        // 这里补一条 300dpi，贴进文档就是 40mm。
        if (!b || !window.SealPng) return res(b);
        var fr = new FileReader();
        fr.onload = function () {
          try {
            var out = window.SealPng.setDpi(fr.result, dpi || 300);
            // 凭证留痕：写入 Software / 是否人工编辑 / 处理步骤（tEXt），导出物可自证来源
            if (meta && window.SealPng.setText) out = window.SealPng.setText(out, meta);
            res(new Blob([out], { type: 'image/png' }));
          } catch (e) { res(b); }
        };
        fr.onerror = function () { res(b); };
        fr.readAsArrayBuffer(b);
      }, 'image/png');
    });
  }

  /** 导出 PNG 的 tEXt 留痕：标明来源、是否经过人工/自动修补、以及修补步骤数 */
  function exportMeta(it) {
    var nEdits = (it && it.edits && it.edits.length) || 0;
    var nFills = (it && it.fills && it.fills.length) || 0;
    var repaired = !!(it && it.fixRgba);
    var edited = nEdits + nFills > 0 || repaired;
    return {
      Software: 'seal-ai',
      'seal-ai.edited': edited ? 'true' : 'false',
      'seal-ai.steps': 'edits=' + nEdits + ';fills=' + nFills + (repaired ? ';repaired=true' : ''),
      'seal-ai.generated': new Date().toISOString()
    };
  }

  function download(blob, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
  }

  function baseName(it) {
    var n = it.name || 'seal';
    return n.replace(/\.[^.]+$/, '');
  }

  /* 预览即全分辨率？(长边 ≤ MAX_PREVIEW 时 srcPreview 与 srcFull 是同一尺寸)
     这种图"已处理"的预览结果 == 全分辨率结果，导出/打包可直接复用，不必重算。 */
  function previewIsFullRes(it) {
    return !!(it && it.preview && it.preview.outs && it.preview.outs.length &&
      it.srcFull && it.srcPreview &&
      it.srcPreview.width === it.srcFull.width && it.srcPreview.height === it.srcFull.height);
  }
  function cloneCanvas(src) {
    var c = document.createElement('canvas');
    c.width = src.width; c.height = src.height;
    c.getContext('2d', { willReadFrequently: true }).drawImage(src, 0, 0);
    return c;
  }

  /** 这张图实际要用的参数：优先它自己保存的那套，再叠加"自动预设" */
  function optsForItem(it) {
    var opts = Object.assign({}, BASE_OPTS, (it && it.opts) || S.opts);
    if (S.smartfix) {
      // 「一键智能修复」：逐图按信号自适应算策略，不同章得到不同参数
      var plan = planFor(it);
      if (plan) { opts = Object.assign({}, BASE_OPTS, plan.opts); it.plan = plan; }
      return opts;
    }
    if (S.autoPreset && !S.presetManual) {
      var rec = recommendFor(it);
      if (rec) {
        opts = optsForPreset(rec.key, opts.colorMode);
        it.rec = rec;
      }
    }
    return opts;
  }

  /** 全分辨率重算一遍再导出 */
  function exportItem(it, mode) {
    busyOn(mode === 'mask' ? '导出蒙版（重算中）…' : '导出 PNG（重算中）…');
    return nextFrame().then(function () {
      return loadItem(it);
    }).then(function () {
      var need = (S.locate || S.engine === 'ai');
      busyText(need ? '识别印章区域…' : '原分辨率重算…');
      return paintYield().then(function () { return need ? ensureRegions(it) : null; });
    }).then(function () {
      busyText('原分辨率重算…');
      return paintYield();
    }).then(function () {
      // 用这张图自己的参数（跨图切来切去也不会串档），而不是面板上的当前值
      var jobs = [];
      var build;
      if (it.fixRgba && mode !== 'mask') {
        // 这张图做过样章修复：直接用全分辨率修复结果（重算会丢补进去的笔画）
        var fcv = toCanvas(it.fixRgba, it.fixW, it.fixH);
        applyFills(fcv, it.fills, it.srcFull.width, it.srcFull.height, it.fixBox.x, it.fixBox.y);
        applyEdits(fcv, it.edits, it.srcFull.width, it.srcFull.height, it.fixBox.x, it.fixBox.y, inkColor(it));
        var _opx = outPx(); if (_opx) fcv = resizeSquare(fcv, _opx);
        jobs.push({ canvas: fcv, name: baseName(it) + '_seal.png' });
        build = Promise.resolve();
      } else {
        var opts = optsForItem(it);
        it.opts = Object.assign({}, opts);
        var reusePrev = previewIsFullRes(it);
        var srcR = reusePrev ? Promise.resolve(it.preview) : runOn(it.srcFull, opts, it.regions, it.maskCanvas);
        build = srcR.then(function (r) {
          r.outs.forEach(function (o, i) {
            var base = mode === 'mask' ? o.mask : o.canvas;
            // 复用预览结果时克隆，避免原地填充/笔迹污染预览
            var cv = reusePrev ? cloneCanvas(base) : base;
            // 先填充后叠笔迹：橡皮能擦掉填过的颜色
            if (mode !== 'mask') applyFills(cv, it.fills, it.srcFull.width, it.srcFull.height, o.box.x, o.box.y);
            if (mode !== 'mask') applyEdits(cv, it.edits, it.srcFull.width, it.srcFull.height, o.box.x, o.box.y, inkColor(it));
            if (mode !== 'mask') { var _opx2 = outPx(); if (_opx2) cv = resizeSquare(cv, _opx2); }
            var suffix = r.outs.length > 1 ? '_seal' + (i + 1) : '_seal';
            if (mode === 'mask') suffix += '_mask';
            jobs.push({ canvas: cv, name: baseName(it) + suffix + '.png' });
          });
        });
      }
      return build.then(function () {
        busyText('生成 PNG…');
        return Promise.all(jobs.map(function (j) {
          return canvasToBlob(j.canvas, S.outDpi, exportMeta(it)).then(function (b) { j.blob = b; return j; });
        })).then(function (done) {
          done.forEach(function (j) { download(j.blob, j.name); });
          toast('已导出 ' + done.length + ' 个文件', 'ok');
        });
      });
    }).then(function (v) { busyOff(); return v; },
            function (e) { busyOff(); throw e; });
  }

  /* ---------------- 样章修复（同章配准 + 缺口补全） ----------------
   * 同一枚章：选一张干净的作「参考样章」，对破损图配准圆心/半径/旋转角，
   * 只在"目标缺墨、样章有墨"且贴着目标已有笔迹处补上样章的字迹（见 js/repair.js）。
   */

  /** 从蒙版画布取 alpha（蒙版 canvas 的 R 通道就是 alpha 0-255） */
  function alphaFromCanvas(cv, w, h) {
    var d = cv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    var a = new Uint8ClampedArray(w * h);
    for (var i = 0; i < w * h; i++) a[i] = d[i * 4];
    return a;
  }

  /** 圆章几何：优先用 classic 拟合的圆（trimCx/trimCy/trimR），否则交给 repair 兜底估 */
  function geomOf(stats) {
    if (stats && stats.trimR > 4 && stats.trimCx != null && stats.trimCy != null) {
      return { cx: stats.trimCx, cy: stats.trimCy, r: stats.trimR };
    }
    return null;
  }

  function updateRefUI() {
    if (!el.refName) return;
    if (S.ref) {
      el.refName.hidden = false;
      el.refName.textContent = '参考样章：' + S.ref.name + '（' + S.ref.width + '×' + S.ref.height + '）';
    } else {
      el.refName.hidden = true;
    }
  }

  /** 原分辨率抠出当前图第一个输出，转成 repair 需要的 {data,alpha,geom} */
  function extractOut(it) {
    return loadItem(it).then(function () {
      var need = (S.locate || S.engine === 'ai');
      return need ? ensureRegions(it) : null;
    }).then(function () {
      var opts = optsForItem(it);
      it.opts = Object.assign({}, opts);
      return runOn(it.srcFull, opts, it.regions, it.maskCanvas).then(function (r) {
        if (!r.outs.length) return null;
        var o = r.outs[0];
        var w = o.canvas.width, h = o.canvas.height;
        return {
          out: o, w: w, h: h,
          data: o.canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data,
          alpha: alphaFromCanvas(o.mask, w, h),
          geom: geomOf(o.stats)
        };
      });
    });
  }

  function setRef() {
    var it = activeItem();
    if (!it) return toast('先加一张图片', 'err');
    busyDo('准备参考样章（原分辨率）…', function () {
      return extractOut(it).then(function (e) {
        if (!e) return toast('这张图没检出印章', 'err');
        S.ref = { width: e.w, height: e.h, data: e.data, alpha: e.alpha, geom: e.geom, name: it.name };
        updateRefUI();
        say('参考样章已就位');
        toast('已设为参考样章：' + it.name, 'ok');
      });
    });
  }

  /** 预览分辨率上把参考样章补进当前结果（仅显示用） */
  function applyFixToPreview(it) {
    if (!S.ref || !it || !it.preview || !it.preview.outs.length || !window.SealRepair) return null;
    var o = it.preview.outs[0];
    var w = o.canvas.width, h = o.canvas.height;
    var tgt = {
      width: w, height: h,
      data: o.canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data,
      alpha: alphaFromCanvas(o.mask, w, h)
    };
    var res = window.SealRepair.repair(S.ref, tgt, { refGeom: S.ref.geom, tgtGeom: geomOf(o.stats) });
    if (!res.ok) return res;
    o.canvas = toCanvas(res.rgba, w, h);
    it.display = buildDisplay(it.srcPreview, it.preview);
    it.compDirty = true;
    return res;
  }

  function repairActive() {
    var it = activeItem();
    if (!it) return toast('先加一张图片', 'err');
    if (!S.ref) return toast('先选一张干净图点「设为参考样章」', 'err');
    if (!window.SealRepair) return toast('修复模块未加载', 'err');
    busyDo('样章配准 + 缺口补全（原分辨率）…', function () {
      return extractOut(it).then(function (e) {
        if (!e) return toast('这张图没检出印章', 'err');
        var res = window.SealRepair.repair(S.ref,
          { width: e.w, height: e.h, data: e.data, alpha: e.alpha },
          { refGeom: S.ref.geom, tgtGeom: e.geom });
        if (!res.ok) return toast('修复失败：' + (res.reason || ''), 'err');
        // 全分辨率修复结果（导出用）
        it.fixRgba = res.rgba; it.fixW = e.w; it.fixH = e.h; it.fixBox = e.out.box;
        it.fixStats = { angle: res.angle, scale: res.scale, added: res.added };
        var prev = applyFixToPreview(it);
        renderThumbs(); render();
        if (prev && !prev.ok) toast('预览步失败：' + prev.reason, 'err');
        say('样章修复完成 · ' + res.reason);
        toast('修复完成 · ' + res.reason, 'ok');
      });
    });
  }

  /* ---------------- 批量 ---------------- */

  function processAllFull() {
    var jobs = S.items.slice();
    var blobs = [];
    var idx = 0;
    say('批量处理中…');
    busyOn('批量处理中…');
    return new Promise(function (resolve, reject) {
      function step() {
        if (idx >= jobs.length) return resolve(blobs);
        var it = jobs[idx];
        say('批量处理 ' + (idx + 1) + ' / ' + jobs.length + '：' + it.name);
        busyText('批量处理 ' + (idx + 1) + ' / ' + jobs.length + '…');
        loadItem(it).then(function () {
          var need = (S.locate || S.engine === 'ai');
          return (need ? ensureRegions(it) : Promise.resolve(null)).then(function () {
            // 批量逐图取参数：优先这张图自己保存的那套（用户调过的），
            // 没调过才落回当前面板 / 自动预设。以前这里直接用 S.opts，
            // 结果批量里所有图都被套成"当前这张"的参数。
            var opts = optsForItem(it);
            it.opts = Object.assign({}, opts);
            // 已处理且预览即全分辨率 → 结果与重算逐字节相同，直接复用，不再跑引擎
            if (previewIsFullRes(it)) return { r: it.preview, reuse: true };
            return runOn(it.srcFull, opts, it.regions, it.maskCanvas).then(function (r) {
              return { r: r, reuse: false };
            });
          });
        }).then(function (res) {
          var r = res.r, reuse = res.reuse;
          var ps = [];
          r.outs.forEach(function (o, i) {
            // 复用时克隆画布：applyFills/applyEdits 是原地画，不能污染预览结果
            var cv = reuse ? cloneCanvas(o.canvas) : o.canvas;
            applyFills(cv, it.fills, it.srcFull.width, it.srcFull.height, o.box.x, o.box.y);
            applyEdits(cv, it.edits, it.srcFull.width, it.srcFull.height, o.box.x, o.box.y, inkColor(it));
            var _opx3 = outPx(); if (_opx3) cv = resizeSquare(cv, _opx3);
            var suffix = r.outs.length > 1 ? '_seal' + (i + 1) : '_seal';
            ps.push(canvasToBlob(cv, S.outDpi, exportMeta(it)).then(function (b) {
              blobs.push({ name: baseName(it) + suffix + '.png', data: b });
            }));
          });
          return Promise.all(ps);
        }).then(function () {
          idx++;
          setTimeout(step, 30);
        }).catch(function (e) { reject(e); });
      }
      setTimeout(step, 0);
    }).then(function (v) { busyOff(); return v; },
            function (e) { busyOff(); throw e; });
  }

  function exportZip() {
    if (!S.items.length) return toast('先加图片', 'err');
    el.btnZip.disabled = true;
    busyOn('批量处理中…');
    processAllFull().then(function (list) {
      busyText('打包 ZIP…');
      var files = [];
      var chain = list.reduce(function (p, b) {
        return p.then(function () {
          return b.data.arrayBuffer().then(function (buf) {
            files.push({ name: b.name, data: new Uint8Array(buf) });
          });
        });
      }, Promise.resolve());
      return chain.then(function () {
        // 同名不同源（"1 - 副本.png" 这类）在压缩包里会互相盖掉，这里补序号
        var used = {}, fixed = [];
        files.forEach(function (f) {
          var nm2 = f.name, i = 2;
          while (used[nm2]) {
            nm2 = f.name.replace(/\.png$/i, '_' + i + '.png');
            i++;
          }
          used[nm2] = 1;
          fixed.push({ name: nm2, data: f.data });
        });
        var zip = SimpleZip.build(fixed);
        var ts = new Date();
        var nm = '印章提取_' + ts.getFullYear() + ('0' + (ts.getMonth() + 1)).slice(-2) + ('0' + ts.getDate()).slice(-2) + '_' + ts.getHours() + ts.getMinutes() + '.zip';
        download(zip, nm);
        toast('已打包 ' + files.length + ' 张', 'ok');
        say('打包完成');
      });
    }).catch(function (e) {
      console.error(e);
      toast('打包失败：' + (e.message || e), 'err');
    }).then(function () {
      el.btnZip.disabled = false;
      busyOff();
    });
  }

  /* ---------------- 控件绑定 ---------------- */

  function weightLabel(v) {
    v = Number(v) || 0;
    if (v === 0) return '原样';
    var px = Math.abs(v) <= 55 ? 1 : 2;
    return (v < 0 ? '收细 ' : '加粗 ') + px + 'px';
  }

  function syncControls() {
    el.sSens.value = S.opts.sensitivity;
    el.sSoft.value = S.opts.softness;
    el.sStrength.value = S.opts.strength;
    el.sCrisp.value = S.opts.crisp;
    el.sWeight.value = S.opts.weight;
    el.sBridge.value = S.opts.bridge;
    el.sDesp.value = S.opts.despeckle;
    el.sColorize.value = S.opts.colorize;
    el.colorPick.value = S.opts.sealColor;
    el.vSens.textContent = S.opts.sensitivity;
    el.vSoft.textContent = S.opts.softness;
    el.vStrength.textContent = S.opts.strength;
    el.vCrisp.textContent = S.opts.crisp;
    el.sTrim.value = S.opts.circleTrim===undefined ? 60 : S.opts.circleTrim;
    el.vTrim.textContent = (S.opts.circleTrim===undefined ? 60 : S.opts.circleTrim) > 0 ? '开' : '关';
    el.sNarrow.value = S.opts.autoNarrow;
    el.vNarrow.textContent = S.opts.autoNarrow;
    el.vWeight.textContent = weightLabel(S.opts.weight);
    el.vBridge.textContent = S.opts.bridge;
    el.vDesp.textContent = S.opts.despeckle;
    el.vColorize.textContent = S.opts.colorize;
    if (el.sRepush) {
      var rv = S.opts.faithPushStrength === undefined ? 1 : S.opts.faithPushStrength;
      el.sRepush.value = Math.round(rv * 100);
      el.vRepush.textContent = rv <= 0 ? '关' : Math.round(rv * 100);
    }
    Array.prototype.forEach.call(document.querySelectorAll('#colorSeg button'), function (b) {
      b.classList.toggle('on', b.dataset.mode === S.opts.colorMode);
    });
    Array.prototype.forEach.call(document.querySelectorAll('#presetRow button'), function (b) {
      b.classList.toggle('on', b.dataset.preset === S.preset);
      b.classList.toggle('rec', !!(S.autoPreset && S.rec && b.dataset.preset === S.rec.key));
    });
    Array.prototype.forEach.call(document.querySelectorAll('#engineSeg button'), function (b) {
      b.classList.toggle('on', b.dataset.engine === S.engine);
    });
    el.locateToggle.checked = S.locate;
    if (el.aiSlideToggle) el.aiSlideToggle.checked = S.aiSlide;
    el.microToggle.checked = (S.opts.microStroke !== false && S.opts.smallTextBoost !== false);
    if (el.btnMirror) el.btnMirror.classList.toggle('on', !!S.opts.mirror);
    if (el.btnRoi) el.btnRoi.classList.toggle('on', !!S.roiRefine);
    if (el.btnSplit) el.btnSplit.classList.toggle('on', !!S.splitMulti);
    if (el.btnDeskew) el.btnDeskew.classList.toggle('on', !!S.autoDeskew);
    if (el.btnPreset) el.btnPreset.classList.toggle('on', !!S.autoPreset);
    if (el.engineFoldTip) {
      el.engineFoldTip.textContent = (S.engine === 'ai' ? '模型分割' : '经典算法') +
        ' · ' + (SealAI && SealAI.active && SealAI.active() ? '模型就绪' : '模型未加载');
    }
    el.outSize.value = S.outSize;
    if (el.outDpi) el.outDpi.value = String(S.outDpi);
    if (el.previewDpi) el.previewDpi.value = S.previewDpi;
  }

  var reTimer = 0;
  function schedule() {
    clearTimeout(reTimer);
    reTimer = setTimeout(processActive, 180);
  }

  /** 预设 → 一套完整参数（每次都从基准重来，预设里没写的键回基准值） */
  function optsForPreset(key, baseColorMode) {
    var p = PRESETS[key];
    if (!p) return null;
    var next = Object.assign({}, BASE_OPTS);
    var src = p.base ? Object.assign({}, PRESETS[p.base] || {}, p) : p;
    Object.keys(src).forEach(function (k) {
      if (k === 'label' || k === 'auto' || k === 'colorMode' || k === 'base' || k === 'post') return;
      next[k] = src[k];
    });
    next.auto = !!src.auto;
    if (src.colorMode) next.colorMode = src.colorMode;
    else if (baseColorMode === 'blue' && key !== 'blue') next.colorMode = 'auto';
    return next;
  }

  /**
   * 取这一页第一枚章（收紧后的框）缩到 520px 的 ImageData，供推荐/规划共用。
   * 只看墨量/平均浓度/黑字占比/色相/锐度，不看文件名。
   */
  var hintTimer = 0;
  function presetLabel(key) { return (PRESETS[key] && PRESETS[key].label) || key; }
  function recTypeLabel(rec) {
    var map = {
      std: '干净红章', hybrid: '翻拍/偏糊的章', scan: '扫描件', photo: '翻拍章',
      faint: '淡章', dirty: '斑驳老章', overtext: '压在黑字上的章', blue: '蓝章',
      original: '钢印/黑白章', auto: '常规章', refix: '老淡印章'
    };
    return map[rec.key] || '这张章';
  }
  function routeLabel(route) {
    var map = { steel: '钢印/无色压痕', fog: '重灰雾提形', overtext: '去正文保真', shadow: '去灰雾', rebuild: '去噪保真', flatten: '匀色去斑', fade: '提实淡章', clean: '轻度提实' };
    return map[route] || route;
  }
  function showAutoHint(text, keep) {
    if (!el.autoHint) return;
    el.autoHint.textContent = text;
    el.autoHint.hidden = false;
    el.autoHint.className = 'autohint' + (keep ? ' manual' : '');
    clearTimeout(hintTimer);
    if (!keep) hintTimer = setTimeout(function () { if (el.autoHint) el.autoHint.hidden = true; }, 7000);
  }

  function sampleSealData(it) {
    if (!window.SealPreset || !it || !it.srcPreview) return null;
    var src = it.srcPreview, u = null;
    if (S.locate && it.regions && it.regions.length) {
      var r = it.regions[0];
      var pad = Math.max(r.nw, r.nh) * 0.12;
      var x0 = Math.max(0, (r.nx - pad / 2) * src.width);
      var y0 = Math.max(0, (r.ny - pad / 2) * src.height);
      var x1 = Math.min(src.width, (r.nx + r.nw + pad / 2) * src.width);
      var y1 = Math.min(src.height, (r.ny + r.nh + pad / 2) * src.height);
      u = refineUnit(src, { x: Math.round(x0), y: Math.round(y0), w: Math.round(x1 - x0), h: Math.round(y1 - y0) });
    } else {
      u = refineUnit(src, { x: 0, y: 0, w: src.width, h: src.height });
    }
    var k = Math.min(1, 520 / Math.max(u.w, u.h));
    var cw = Math.max(1, Math.round(u.w * k)), ch = Math.max(1, Math.round(u.h * k));
    var cv = document.createElement('canvas');
    cv.width = cw; cv.height = ch;
    var cx = cv.getContext('2d', { willReadFrequently: true });
    cx.imageSmoothingQuality = 'high';
    cx.drawImage(src, u.x, u.y, u.w, u.h, 0, 0, cw, ch);
    return { data: cx.getImageData(0, 0, cw, ch), side: Math.min(u.w, u.h) };
  }

  function recommendFor(it) {
    var s = sampleSealData(it);
    if (!s) return null;
    var rec = window.SealPreset.recommend(s.data, { side: s.side });
    if (!rec || !PRESETS[rec.key]) return null;
    rec.label = PRESETS[rec.key].label;
    return rec;
  }

  /**
   * 「一键智能修复」的逐图决策：量这枚章的特征 → 交给 SealSmartfix.plan() 决定
   * 走哪条修复路线、修到什么程度。不同章得到不同的参数。
   */
  function planFor(it) {
    var s = sampleSealData(it);
    if (!s || !window.SealSmartfix) return null;
    var sig = window.SealPreset.stats(s.data);
    var plan = window.SealSmartfix.plan(sig);
    if (plan) plan.sig = sig;
    return plan;
  }

  function applyPreset(key) {
    var next = optsForPreset(key, S.opts.colorMode);
    if (!next) return;
    S.smartfix = (key === 'smartfix');   // 只有「一键智能修复」走逐图自适应
    S.preset = key;
    S.opts = next;
    if (S.smartfix) { var it = S.items[S.active]; var pl = it ? planFor(it) : null; if (pl) S.opts = Object.assign({}, BASE_OPTS, pl.opts); }
    syncControls();
    schedule();
  }

  function bind() {
    el.fileInput.addEventListener('change', function (e) {
      addFiles(e.target.files);
      e.target.value = '';
    });

    // 整个中间画布区就是上传区：空态点一下选择、随时可拖入
    el.stageBody.addEventListener('click', function (e) {
      if (!el.stageBody.classList.contains('idle')) return;
      if (e.target.closest && e.target.closest('.rail, .rail-size')) return;
      el.fileInput.click();
    });
    ['dragenter', 'dragover'].forEach(function (ev) {
      el.stageBody.addEventListener(ev, function (e) { e.preventDefault(); el.stageBody.classList.add('hot'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      el.stageBody.addEventListener(ev, function (e) { e.preventDefault(); el.stageBody.classList.remove('hot'); });
    });
    el.stageBody.addEventListener('drop', function (e) {
      if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
    });
    document.addEventListener('paste', function (e) {
      var items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      var fs = [];
      for (var i = 0; i < items.length; i++) {
        if (items[i].type.indexOf('image') >= 0) fs.push(items[i].getAsFile());
      }
      if (fs.length) addFiles(fs);
    });

    el.viewTabs.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      S.view = b.dataset.view;
      Array.prototype.forEach.call(el.viewTabs.children, function (x) { x.classList.toggle('on', x === b); });
      render();
    });

    // 「40mm 实尺 / 自适应」切换已移除，预览恒为自适应（见 render 的结果分支）

    el.btnCompare.addEventListener('click', function () {
      S.compare = !S.compare;
      el.btnCompare.classList.toggle('on', S.compare);
      S.compareX = 0.5;
      el.viewport.style.cursor = S.compare ? 'ew-resize' : '';
      render();
    });

    el.presetRow.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      // 手动点预设 = 当前这张就用我选的这套：只锁这张图，不关「自动预设」，
      // 切到别的图时仍会按那张图重新推荐。
      S.presetManual = true;
      applyPreset(b.dataset.preset);
      syncControls();
      showAutoHint('已用【' + presetLabel(b.dataset.preset) + '】（你手动选的）', true);
    });

    if (el.btnSmartFix) el.btnSmartFix.addEventListener('click', function () {
      S.presetManual = true;
      applyPreset('smartfix');
      syncControls();
      showAutoHint('一键智能修复：已把这张章修成干净实心电子章（淡章/老章/压字都能救）', true);
    });

    el.engineSeg.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      S.engine = b.dataset.engine;
      syncControls();
      if (S.engine === 'ai') toast('模型分割：SealNet 的笔画级 alpha 直接当蒙版，适合糊图/淡章/偏色；细线与编号仍更稳走经典算法');
      schedule();
    });

    el.locateToggle.addEventListener('change', function () {
      S.locate = el.locateToggle.checked;
      if (S.locate) ensureModel().catch(function (e) { toast(e.message, 'err'); S.locate = false; el.locateToggle.checked = false; });
      schedule();
    });

    if (el.aiSlideToggle) el.aiSlideToggle.addEventListener('change', function () {
      S.aiSlide = el.aiSlideToggle.checked;
      S.items.forEach(function (it) { it.regions = null; it.maskCanvas = null; });
      if (S.aiSlide) ensureModel().catch(function (e) { toast(e.message, 'err'); });
      schedule();
    });

    el.modelSel.addEventListener('change', function () {
      S.modelKey = el.modelSel.value;
      // 换模型后旧的区域/蒙版全部作废，重算一遍
      S.items.forEach(function (it) { it.regions = null; it.maskCanvas = null; it.segMs = 0; });
      el.modelBadge.textContent = '模型切换中…';
      el.modelBadge.className = 'badge';
      ensureModel().then(function () { schedule(); })
        .catch(function (e) { toast('模型切换失败：' + e.message + '（检查 models/models.json 与文件路径）', 'err'); });
    });

    el.colorSeg.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      S.opts.colorMode = b.dataset.mode;
      syncControls();
      schedule();
    });

    [['sSens', 'sensitivity'], ['sSoft', 'softness'], ['sStrength', 'strength'],
     ['sCrisp', 'crisp'], ['sNarrow', 'autoNarrow'], ['sWeight', 'weight'], ['sBridge', 'bridge'], ['sDesp', 'despeckle'], ['sTrim', 'circleTrim'], ['sColorize', 'colorize']].forEach(function (pair) {
      var node = $(pair[0]);
      node.addEventListener('input', function () {
        S.opts[pair[1]] = Number(node.value);
        S.opts.auto = false;      // 手动拖过滑块 = 自己接管，不再自动改
        S.preset = '';
        syncControls();
        schedule();
      });
    });

    el.colorPick.addEventListener('input', function () {
      S.opts.sealColor = el.colorPick.value;
      S.opts.sealColorCustom = true;   // 手动选过颜色就不再自动套蓝章色
      schedule();
    });

    if (el.sRepush) {
      el.sRepush.addEventListener('input', function () {
        S.opts.faithPushStrength = Number(el.sRepush.value) / 100;
        S.opts.auto = false;
        S.preset = '';
        syncControls();
        schedule();
      });
    }

    el.microToggle.addEventListener('change', function () {
      // 一个开关管两条小字通道：结构通道（microStroke）+ 整块重归一（smallTextBoost）。
      // 关掉就是"不做任何小字特殊处理"，编号按正文同一套阈值走。
      S.opts.microStroke = el.microToggle.checked;
      S.opts.smallTextBoost = el.microToggle.checked;
      S.opts.auto = false;
      say(el.microToggle.checked ? '小字通道已开' : '小字通道已关');
      schedule();
    });

    if (el.btnPreset) {
      el.btnPreset.addEventListener('click', function () {
        S.autoPreset = !S.autoPreset;
        if (S.autoPreset) { S.presetManual = false; S.rec = null; S.smartfix = false; }
        syncControls();
        say(S.autoPreset ? '自动预设已开（按章的样子挑预设）' : '自动预设已关（用你当前手动选的预设）');
        schedule();
      });
    }

    if (el.btnRoi) {
      el.btnRoi.addEventListener('click', function () {
        S.roiRefine = !S.roiRefine;
        var it = activeItem();
        if (it) { it.regions = it.regions; }     // 区域本身不变，重算时按新开关收框
        syncControls();
        say(S.roiRefine ? '自动收框已开（ROI 只留墨迹 + 少量留白）' : '自动收框已关（按原框整块抠）');
        schedule();
      });
    }

    if (el.btnDeskew) {
      el.btnDeskew.addEventListener('click', function () {
        S.autoDeskew = !S.autoDeskew;
        S.items.forEach(function (it) { it.srcFull = null; it.srcPreview = null; it.regions = null; it.maskCanvas = null; it.preview = null; });
        syncControls();
        say(S.autoDeskew ? '自动摆正已开（按正文角度把整页转正）' : '自动摆正已关（保持原始角度）');
        schedule();
      });
    }

    if (el.btnSplit) {
      el.btnSplit.addEventListener('click', function () {
        S.splitMulti = !S.splitMulti;
        syncControls();
        say(S.splitMulti ? '一页多章已开（一个框里有几枚章就出几张）' : '一页多章已关（一个框只出一张）');
        schedule();
      });
    }

    if (el.btnMirror) {
      el.btnMirror.addEventListener('click', function () {
        S.opts.mirror = !S.opts.mirror;
        syncControls();
        say(S.opts.mirror ? '已水平镜像（预览与导出都翻）' : '已取消镜像');
        schedule();
      });
    }

    /* ---- 画布左侧竖向工具条：画笔 / 橡皮 / 撤销 / 对比 / 适配 ---- */
    if (el.toolRail) {
      var railBtns = Array.prototype.slice.call(el.toolRail.querySelectorAll('.rail-btn'));
      var RAIL_TIP = {
        brush: ['画笔 · 补笔', '按住左键在结果上画印泥：缺笔、断环、漏掉的编号这样补。颜色跟着「印章颜色」走。'],
        eraser: ['橡皮 · 擦除', '按住涂掉多余的红点、杂边、周边渗墨，涂过的地方变透明。'],
        undo: ['撤销', '撤掉上一步操作（画笔、橡皮、填充、补空洞都算）。也可按 Ctrl+Z。所有修改只在结果视图显示。'],
        wand: ['魔棒选取', '点印章上的色块（字/星/环）自动圈选；Shift=加选，Alt=减选。选好后可填充或擦除。'],
        eyedrop: ['吸管取色', '点印章上的颜色吸取为「填充色」，随后可一键自动填色或填充选区。'],
        compare: ['对比', '左半原图、右半结果，一眼看出补了哪里、擦了哪里。'],
        fit: ['适配', '回到「自适应」整图视图。40mm 实尺下不下笔，要修笔先切回来。']
      };

      function hideTip() { if (el.railTip) el.railTip.classList.remove('in'); }

      function showTip(btn) {
        var key = btn.dataset.tool || ('act:' + btn.dataset.act);
        var d = RAIL_TIP[key];
        if (!d || !el.railTip) return;
        el.railTip.innerHTML = '<b>' + d[0] + '</b>' + d[1];
        var rb = btn.getBoundingClientRect();
        var sb = el.stageBody.getBoundingClientRect();
        el.railTip.style.left = Math.round(rb.right - sb.left + 9) + 'px';
        el.railTip.style.top = Math.round(rb.top - sb.top) + 'px';
        el.railTip.classList.add('in');
      }

      function updateSelBar() {
        if (!el.selBar) return;
        var it = activeItem();
        // 结果视图下常显：一键自动填色/填充色随时可用，无需先切工具
        var show = !!(it && it.display && S.view === 'result');
        el.selBar.hidden = !show;
        // 用户没手动选过色时，色块显示"这枚章自身的墨色"（补色/补空洞/实心化都用它）
        if (show && !S.fillUser && el.fillColor) el.fillColor.value = sealInkColor(it);
      }
      updateSelBarFn = updateSelBar;

      function setSealColor(hex) {
        if (!hex) return;
        S.opts.sealColor = hex;
        S.opts.sealColorCustom = true;      // 手选/吸取过颜色就不再自动套蓝章色
        if (el.colorPick) el.colorPick.value = hex;
        if (el.rbColor) el.rbColor.value = hex;
        if (el.fillColor) el.fillColor.value = hex;
        schedule();
      }

      function setTool(t) {
        S.tool = (S.tool === t) ? null : t;
        railBtns.forEach(function (b) {
          var k = b.dataset.tool;
          if (k && k !== 'undo') b.classList.toggle('on', S.tool === k);
        });
        var isPaint = (S.tool === 'brush' || S.tool === 'eraser');
        el.stageBody.classList.toggle('painting', isPaint);
        el.stageBody.classList.toggle('tool-eraser', S.tool === 'eraser');
        if (el.railSize) el.railSize.classList.toggle('show', isPaint);
        updateSelBar();
        if (S.tool === 'brush') say('画笔：按住左键在结果上补笔（笔头 ' + S.brush + 'px）');
        else if (S.tool === 'eraser') say('橡皮：按住左键擦掉多余的红点和杂边（笔头 ' + S.brush + 'px）');
        else if (S.tool === 'marquee') say('矩形选择：拖框选中；Shift=加选，Alt=减选');
        else if (S.tool === 'lasso') say('套索：按住手绘选区；Shift=加选，Alt=减选');
        else if (S.tool === 'wand') say('魔棒：点选相近颜色整块（文字/星）；Shift=加选，Alt=减选');
        else if (S.tool === 'eyedrop') say('吸管：点印章上的颜色，作为填充色');
        else say('已退出工具，回到浏览状态');
      }

      function undoStroke() {
        var it = activeItem();
        if (!it) return toast('没有可撤销的操作', 'err');
        var e = (it.edits && it.edits.length) ? it.edits[it.edits.length - 1] : null;
        var f = (it.fills && it.fills.length) ? it.fills[it.fills.length - 1] : null;
        if (!e && !f) return toast('没有可撤销的操作', 'err');
        // 按"最近做的"撤销：有填充才可能撤填充；两种都有时比较各自最后序号
        var useFill = f ? (e ? (f.seq || 0) > (e.seq || 0) : true) : false;
        if (useFill) it.fills.pop(); else it.edits.pop();
        markDirty(it);
        render();
        say('已撤销上一步（笔迹 / 填充 / 补空洞）');
      }

      // Ctrl/Cmd+Z 撤销上一步
      window.addEventListener('keydown', function (e) {
        if (!(e.ctrlKey || e.metaKey) || e.shiftKey) return;
        if (e.key !== 'z' && e.key !== 'Z') return;
        var t = e.target;
        if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
        var it = activeItem();
        if (!it || !it.display) return;
        e.preventDefault();
        undoStroke();
      });

      var painting = false, paintRaf = 0, compareDrag = false;
      function schedulePaint() {
        if (paintRaf) return;
        paintRaf = requestAnimationFrame(function () { paintRaf = 0; render(); });
      }

      function localPt(e) {
        var g = S.geo;
        if (!g) return null;
        var r = el.viewport.getBoundingClientRect();
        var lx = e.clientX - r.left, ly = e.clientY - r.top;
        var ix = (lx - g.dx) / g.scale, iy = (ly - g.dy) / g.scale;
        if (ix < 0 || iy < 0 || ix > g.bigW || iy > g.bigH) return null;
        return { nx: ix / g.bigW, ny: iy / g.bigH };
      }

      el.viewport.addEventListener('pointerdown', function (e) {
        if ((S.tool !== 'brush' && S.tool !== 'eraser') || e.button !== 0) return;
        var it = activeItem();
        if (!it || !it.display) return toast('先加一张图片', 'err');
        if (S.previewSize !== 'fit') return toast('先切到「自适应」视图再修笔（40mm 实尺只用来量尺寸）', 'err');
        if (S.previewDpi !== 'fit') return toast('当前是「实尺预览」，把工具栏「预览DPI」切回「自适应」再修笔', 'err');
        if (S.view !== 'result') return toast('切到「结果」视图再修笔', 'err');
        if (S.compare) return toast('先关掉「对比」再修笔（对比是原图/结果各半，落笔对不准）', 'err');
        var p = localPt(e);
        if (!p) return;
        e.preventDefault();
        try { el.viewport.setPointerCapture(e.pointerId); } catch (err) {}
        painting = true;
        var s = {
          tool: S.tool,
          r: (Number(S.brush) || 14) / Math.min(it.display.width, it.display.height),
          pts: [[p.nx, p.ny]]
        };
        it.edits = it.edits || [];
        s.seq = it.opSeq = (it.opSeq || 0) + 1;
        it.edits.push(s);
        it.curStroke = s;
        markDirty(it);
        schedulePaint();
      });

      el.viewport.addEventListener('pointermove', function (e) {
        if (!painting) return;
        var it = activeItem();
        if (!it || !it.curStroke) return;
        var p = localPt(e);
        if (!p) return;
        var s = it.curStroke;
        var last = s.pts[s.pts.length - 1];
        // 太密的采样只增加数据量，视觉上没有差别
        if (Math.abs(p.nx - last[0]) + Math.abs(p.ny - last[1]) < 0.0012) return;
        s.pts.push([p.nx, p.ny]);
        markDirty(it);
        schedulePaint();
      });

      function endStroke() {
        if (!painting) return;
        painting = false;
        var it = activeItem();
        if (!it || !it.curStroke) return;
        it.curStroke = null;
        markDirty(it);
        render();
        say(it.edits && it.edits.length
          ? '这一笔记下了（这张图共 ' + it.edits.length + ' 笔），导出会一起带走'
          : '没画上');
      }
      el.viewport.addEventListener('pointerup', endStroke);
      el.viewport.addEventListener('pointercancel', endStroke);
      // 鼠标在画布外松开也要收尾，不然下一次点击会接在上一笔上
      window.addEventListener('pointerup', endStroke);

      /* ---- 选区工具：矩形 / 套索 / 魔棒 / 吸管 ---- */
      var selPointer = false;
      function selGuard() {
        if (S.previewSize !== 'fit' || S.previewDpi !== 'fit') { toast('先切到「自适应」视图再选取（实尺视图只用来量尺寸）', 'err'); return false; }
        if (S.view !== 'result') { toast('切到「结果」视图再选取', 'err'); return false; }
        if (S.compare) { toast('先关掉「对比」再选取', 'err'); return false; }
        return true;
      }
      function selMod(e) { return e.altKey ? 'sub' : (e.shiftKey ? 'add' : 'new'); }

      el.viewport.addEventListener('pointerdown', function (e) {
        var t = S.tool;
        if ((t !== 'marquee' && t !== 'lasso' && t !== 'wand' && t !== 'eyedrop') || e.button !== 0) return;
        var it = activeItem();
        if (!it || !it.display) return toast('先加一张图片', 'err');
        if (!selGuard()) return;
        var p = localPt(e);
        if (!p) return;
        e.preventDefault();
        if (t === 'wand') {
          wandSelect(it, p.nx, p.ny, selMod(e));
          render(); updateSelBar();
          if (it.sel && it.sel.active) say('魔棒已选中相近颜色块；可继续加选(Shift)/减选(Alt)');
          return;
        }
        if (t === 'eyedrop') {
          var hex = pickColorAt(it, p.nx, p.ny);
          if (!hex) return toast('这里没有颜色可吸（透明处）', 'err');
          if (el.fillColor) el.fillColor.value = hex;
          S.fillColor = hex;
          S.fillUser = true;
          say('已吸取颜色 ' + hex + '，再点「填充」用到选区');
          return;
        }
        try { el.viewport.setPointerCapture(e.pointerId); } catch (err) {}
        S.selDrag = { kind: t === 'marquee' ? 'rect' : 'lasso', pts: [[p.nx, p.ny]], mode: selMod(e) };
        selPointer = true;
        schedulePaint();
      });

      el.viewport.addEventListener('pointermove', function (e) {
        if (!selPointer || !S.selDrag) return;
        var p = localPt(e);
        if (!p) return;
        var g = S.selDrag;
        if (g.kind === 'rect') g.pts = [g.pts[0], [p.nx, p.ny]];
        else {
          var last = g.pts[g.pts.length - 1];
          if (Math.abs(p.nx - last[0]) + Math.abs(p.ny - last[1]) > 0.0015) g.pts.push([p.nx, p.ny]);
        }
        schedulePaint();
      });

      function endSel() {
        if (!selPointer || !S.selDrag) return;
        selPointer = false;
        var it = activeItem();
        var g = S.selDrag;
        S.selDrag = null;
        if (it && it.display && g) {
          if (g.kind === 'rect' && g.pts.length === 2) {
            var a = g.pts[0], b = g.pts[1];
            if (Math.abs(a[0] - b[0]) > 0.004 && Math.abs(a[1] - b[1]) > 0.004) {
              var x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]);
              var w = Math.abs(b[0] - a[0]), h = Math.abs(b[1] - a[1]);
              selStamp(it, g.mode, function (ctx, mw, mh) { ctx.fillRect(x0 * mw, y0 * mh, w * mw, h * mh); });
            }
          } else if (g.kind === 'lasso' && g.pts.length >= 3) {
            selStamp(it, g.mode, function (ctx, mw, mh) {
              ctx.beginPath();
              for (var i = 0; i < g.pts.length; i++) { var px = g.pts[i][0] * mw, py = g.pts[i][1] * mh; if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py); }
              ctx.closePath(); ctx.fill();
            });
          }
        }
        updateSelBar();
        render();
      }
      el.viewport.addEventListener('pointerup', endSel);
      el.viewport.addEventListener('pointercancel', endSel);
      window.addEventListener('pointerup', endSel);

      function selFill(it, mode) {
        var s = it.sel;
        if (!s || !s.active) return toast('先用魔棒选一块，或点「一键自动填色」', 'err');
        var col = fillColorFor(it);
        var alpha = (Number(el.sFill && el.sFill.value) || 100) / 100;
        fillSelection(it, col, alpha, mode);
        render();
        say(mode === 'erase' ? '已在选区内擦除（导出会一起带走）' : '已用所选颜色填充选区（导出会一起带走）');
      }

      function selFillColor(it) { return fillColorFor(it); }
      function selFillAlpha() { return (Number(el.sFill && el.sFill.value) || 100) / 100; }

      function doAutoFill(it) {
        var n = autoFillInk(it, selFillColor(it), selFillAlpha());
        if (n) { selClear(it); render(); updateSelBar(); say('已自动选中印章墨迹并填成所选颜色（导出会一起带走）'); }
        else toast('没找到可填充的墨迹', 'err');
      }

      function doAutoHoles(it) {
        var n = autoFillHoles(it, selFillColor(it), selFillAlpha());
        if (n) { selClear(it); render(); updateSelBar(); say('已自动补掉墨迹内的小空洞（' + n + ' 像素，导出会一起带走）'); }
        else toast('没找到可补的小空洞', 'err');
      }

      function doSolidify(it) {
        var n = solidifyInk(it, selFillColor(it), undefined, undefined);
        if (n) { selClear(it); render(); updateSelBar(); say('已实心化：淡印泥并入纯色、内部小孔补实（' + n + ' 像素，导出会一起带走）'); }
        else toast('没找到可实心化的墨', 'err');
      }

      if (el.selBar) {
        el.selBar.addEventListener('click', function (e) {
          var b = e.target.closest ? e.target.closest('button[data-selact]') : null;
          if (!b) return;
          var it = activeItem();
          if (!it || !it.display) return;
          var a = b.dataset.selact;
          if (a === 'auto') doAutoFill(it);
          else if (a === 'holes') doAutoHoles(it);
          else if (a === 'solidify') doSolidify(it);
          else if (a === 'fill') selFill(it, 'fill');
          else if (a === 'erase') selFill(it, 'erase');
          else if (a === 'none') { selClear(it); updateSelBar(); render(); say('已取消选区'); }
        });
        if (el.sFill) el.sFill.addEventListener('input', function () { if (el.vFill) el.vFill.textContent = el.sFill.value; });
      }

      // 对比模式：拖动分割线（↔ 手柄）看原图/结果
      function moveCompare(e) {
        var g = S.compareGeo;
        if (!g || !g.dw) return;
        var r = el.viewport.getBoundingClientRect();
        S.compareX = Math.max(0, Math.min(1, (e.clientX - r.left - g.dx) / g.dw));
        render();
      }
      el.viewport.addEventListener('pointerdown', function (e) {
        if (!S.compare || S.view !== 'result' || e.button !== 0) return;
        compareDrag = true;
        try { el.viewport.setPointerCapture(e.pointerId); } catch (err) {}
        moveCompare(e);
        e.preventDefault();
      });
      el.viewport.addEventListener('pointermove', function (e) {
        if (compareDrag) moveCompare(e);
      });
      window.addEventListener('pointerup', function () { compareDrag = false; });

      railBtns.forEach(function (b) {
        b.addEventListener('mouseenter', function () { showTip(b); });
        b.addEventListener('mouseleave', hideTip);
        b.addEventListener('click', function () {
          hideTip();
          var t = b.dataset.tool;
          if (t === 'brush' || t === 'eraser' || t === 'marquee' || t === 'lasso' || t === 'wand' || t === 'eyedrop') {
            // 40mm 实尺视图只量尺寸，坐标对不上，先拦住别让人白涂
            if (S.previewSize !== 'fit') return toast('先切到「自适应」视图再操作（40mm 实尺只用来量尺寸）', 'err');
            if (S.previewDpi !== 'fit') return toast('当前是「实尺预览」，把工具栏「预览DPI」切回「自适应」再操作', 'err');
            if (S.view !== 'result') return toast('切到「结果」视图再操作', 'err');
            if (S.compare) return toast('先关掉「对比」再操作（对比是原图/结果各半，落笔对不准）', 'err');
            return setTool(t);
          }
          if (t === 'undo') return undoStroke();
          var a = b.dataset.act;
          if (a === 'compare') {
            S.compare = !S.compare;
            b.classList.toggle('on', S.compare);
            if (el.btnCompare) el.btnCompare.classList.toggle('on', S.compare);
            S.compareX = 0.5;
            el.viewport.style.cursor = S.compare ? 'ew-resize' : '';
            say(S.compare ? '对比已开：拖动中间 ↔ 手柄看原图/结果' : '已关闭对比');
            return render();
          }
          if (a === 'fit') {
            // 适配 = 回到自适应整图视图
            if (el.sizeTabs) {
              Array.prototype.forEach.call(el.sizeTabs.querySelectorAll('button'), function (x) {
                x.classList.toggle('on', x.dataset.size === 'fit');
              });
            }
            S.previewSize = 'fit';
            render();
          }
        });
      });
    }

    if (el.sBrush) {
      el.sBrush.addEventListener('input', function () {
        S.brush = Number(el.sBrush.value) || 14;
        if (el.vBrush) el.vBrush.textContent = S.brush;
      });
    }

    el.outSize.addEventListener('change', function () { S.outSize = el.outSize.value; });
    if (el.outDpi) el.outDpi.addEventListener('change', function () { S.outDpi = Number(el.outDpi.value) || 300; });
    if (el.previewDpi) el.previewDpi.addEventListener('change', function () { S.previewDpi = el.previewDpi.value; render(); });

    el.btnDownload.addEventListener('click', function () {
      var it = activeItem();
      if (!it) return toast('先加一张图片', 'err');
      say('按原图分辨率导出中…');
      exportItem(it, 'rgba').then(function () { say('已导出'); });
    });

    el.btnMask.addEventListener('click', function () {
      var it = activeItem();
      if (!it) return toast('先加一张图片', 'err');
      say('导出蒙版中…');
      exportItem(it, 'mask').then(function () { say('已导出蒙版'); });
    });

    el.btnProcessAll.addEventListener('click', function () {
      if (!S.items.length) return toast('先加图片', 'err');
      processAllFull().then(function (list) { toast('处理完成 ' + list.length + ' 张，可点打包下载', 'ok'); say('全部处理完成'); });
    });

    el.btnZip.addEventListener('click', exportZip);

    // 顶栏：新手引导（上传入口已改为整块中间画布区）
    if (el.btnGuide) el.btnGuide.addEventListener('click', function () {
      if (window.SealGuide) window.SealGuide.open(0, 'manual');
    });

    el.btnReset.addEventListener('click', function () { applyPreset('photo'); });

    /* ---- 样章修复：设为参考样章 / 用参考样章修复 ---- */
    if (el.btnSetRef) el.btnSetRef.addEventListener('click', setRef);
    if (el.btnRepair) el.btnRepair.addEventListener('click', repairActive);

    /* ---- 按文字重建 ---- */
    el.btnRebuild.addEventListener('click', openRebuild);
    el.rbCancel.addEventListener('click', function () { el.rebuild.classList.remove('show'); });
    el.rebuild.addEventListener('click', function (e) { if (e.target === el.rebuild) el.rebuild.classList.remove('show'); });
    ['rbText', 'rbSub', 'rbNo', 'rbMm'].forEach(function (id) { $(id).addEventListener('input', paintRebuild); });
    ['rbStar', 'rbDouble'].forEach(function (id) { $(id).addEventListener('change', paintRebuild); });
    el.rbColor.addEventListener('input', paintRebuild);
    el.rbText.addEventListener('input', syncRebuildBtn);
    el.rbConfirm.addEventListener('change', syncRebuildBtn);
    el.rbSave.addEventListener('click', doRebuild);

    window.addEventListener('resize', function () { render(); });
    // 画布容器(stageBody)尺寸变化也要重绘：侧栏/右面板挤出或回缩时 window 不一定触发 resize，
    // 旧尺寸的 canvas 比容器宽就会被 overflow:hidden 从右侧裁掉（看起来"右边被截"）。
    if (window.ResizeObserver && el.stageBody) {
      var _roTimer = 0;
      new ResizeObserver(function () {
        clearTimeout(_roTimer);
        _roTimer = setTimeout(function () { render(); }, 60);
      }).observe(el.stageBody);
    }
  }

  /* ---------------- 按文字重建（重绘一枚完整章） ---------------- */

  function rbOpts(dpi) {
    return {
      text: el.rbText.value.trim(),
      sub: el.rbSub.value.trim(),
      no: el.rbNo.value.trim(),
      mm: Number(el.rbMm.value) || 40,
      dpi: dpi || 300,
      color: el.rbColor.value,
      star: el.rbStar.checked,
      double: el.rbDouble.checked
    };
  }

  function paintRebuild() {
    if (!window.SealRebuild) return;
    var o = rbOpts(150);                          // 预览用 150dpi，半尺寸，快
    var res = window.SealRebuild.renderSeal(o);
    var c = el.rbCanvas, ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.drawImage(res.canvas, 0, 0, c.width, c.height);
    var real = Math.round((Number(el.rbMm.value) || 40) * 300 / 25.4);
    el.rbSizeTxt.textContent = real + '×' + real + ' px';
    el.rbMeta.textContent = o.mm + 'mm / ' + real + '×' + real + ' px @300dpi';
    syncRebuildBtn();
  }

  function syncRebuildBtn() {
    el.rbSave.disabled = !(el.rbText.value.trim() && el.rbConfirm.checked);
  }

  function openRebuild() {
    if (!window.SealRebuild) return toast('重建模块没加载', 'err');
    el.rbColor.value = S.opts.sealColor || '#cf0f1c';
    el.rebuild.classList.add('show');
    paintRebuild();
  }

  function doRebuild() {
    if (!(el.rbText.value.trim() && el.rbConfirm.checked)) return;
    busyDo('生成重建印章…', function () {
      var o = rbOpts(300);
      var res = window.SealRebuild.renderSeal(o);
      return canvasToBlob(res.canvas).then(function (b) {
        download(b, '重建_' + (o.text || '印章').replace(/[\\/:*?"<>|]/g, '') + '_' + res.size + 'px.png');
        toast('已生成 ' + res.size + '×' + res.size + ' 透明 PNG', 'ok');
        el.rebuild.classList.remove('show');
      });
    });
  }

  /* ---------------- 启动 ---------------- */

  function init() {
    el.statusText = $('statusText');
    el.perfText = $('perfText');
    el.toast = $('toast');
    el.viewport = $('viewport');
    el.stageBody = $('stageBody');
    el.emptyHint = $('emptyHint');
    el.busy = $('busy');
    el.busyMsg = $('busyMsg');
    el.busyCancel = $('busyCancel');
    if (el.busyCancel) el.busyCancel.addEventListener('click', function () { SealWorker.cancel(); });
    el.stage = el.stageBody;
    el.imgMeta = $('imgMeta');
    el.toolRail = $('toolRail');
    el.railTip = $('railTip');
    el.railSize = $('railSize');
    el.sBrush = $('sBrush');
    el.vBrush = $('vBrush');
    el.selBar = $('selBar');
    el.fillColor = $('fillColor');
    if (el.fillColor) el.fillColor.addEventListener('input', function () { S.fillUser = true; });
    el.sFill = $('sFill');
    el.vFill = $('vFill');
    el.thumbList = $('thumbList');
    el.fileInput = $('fileInput');
    el.viewTabs = $('viewTabs');
    el.sizeTabs = null;   // 「40mm / 自适应」切换已移除，预览恒为自适应
    el.btnCompare = $('btnCompare');
    el.btnMirror = $('btnMirror');
    el.btnRoi = $('btnRoi');
    el.btnSplit = $('btnSplit');
    el.btnDeskew = $('btnDeskew');
    el.btnPreset = $('btnPreset'); el.autoHint = $('autoHint');
    el.presetRow = $('presetRow');
    el.btnSmartFix = $('btnSmartFix');
    el.engineSeg = $('engineSeg');
    el.locateToggle = $('locateToggle');
    el.aiSlideToggle = $('aiSlideToggle');
    el.modelSel = $('modelSel');
    el.modelHint = $('modelHint');
    el.colorSeg = $('colorSeg');
    el.colorPick = $('colorPick');
    el.outSize = $('outSize');
    el.outDpi = $('outDpi');
    el.previewDpi = $('previewDpi');
    el.btnDownload = $('btnDownload');
    el.btnMask = $('btnMask');
    el.btnProcessAll = $('btnProcessAll');
    el.btnZip = $('btnZip');
    el.btnGuide = $('btnGuide');
    el.btnReset = $('btnReset');
    el.btnRebuild = $('btnRebuild');
    el.btnSetRef = $('btnSetRef');
    el.btnRepair = $('btnRepair');
    el.refName = $('refName');
    el.rebuild = $('rebuild');
    el.rbText = $('rbText');
    el.rbSub = $('rbSub');
    el.rbNo = $('rbNo');
    el.rbMm = $('rbMm');
    el.rbStar = $('rbStar');
    el.rbDouble = $('rbDouble');
    el.rbColor = $('rbColor');
    el.rbCanvas = $('rbCanvas');
    el.rbMeta = $('rbMeta');
    el.rbSizeTxt = $('rbSizeTxt');
    el.rbConfirm = $('rbConfirm');
    el.rbCancel = $('rbCancel');
    el.rbSave = $('rbSave');
    el.modelBadge = $('modelBadge');
    el.sSens = $('sSens'); el.vSens = $('vSens');
    el.sSoft = $('sSoft'); el.vSoft = $('vSoft');
    el.sStrength = $('sStrength'); el.vStrength = $('vStrength');
    el.sBridge = $('sBridge'); el.vBridge = $('vBridge');
    el.sCrisp = $('sCrisp'); el.vCrisp = $('vCrisp');
    el.sNarrow = $('sNarrow'); el.vNarrow = $('vNarrow');
    el.sWeight = $('sWeight'); el.vWeight = $('vWeight');
    el.sDesp = $('sDesp'); el.vDesp = $('vDesp');
    el.sTrim = $('sTrim'); el.vTrim = $('vTrim');
    el.sColorize = $('sColorize'); el.vColorize = $('vColorize');
    el.sRepush = $('sRepush'); el.vRepush = $('vRepush');
    el.microToggle = $('microToggle');
    el.engineFoldTip = $('engineFoldTip');

    bind();
    syncControls();
    clearStage();
    setTimeout(function () { render(); }, 60);

    // 进场就预加载模型，并默认打开 AI 自动定位：一次加载，后面处理全部复用，
    // 不用等用户点开关才发现模型没就位（加载失败就退回经典算法，不挡住流程）
    S.locate = true;
    syncControls();

    // 模型清单（models/models.json）——加模型不用改代码，只改这个文件
    var manifestReady = SealAI.loadManifest().then(function (m) {
      var opts = SealAI.list();
      el.modelSel.innerHTML = opts.map(function (o) {
        return '<option value="' + o.key + '">' + o.label + '</option>';
      }).join('');
      S.modelKey = S.modelKey || m.active || (opts[0] && opts[0].key) || 'u2netp';
      el.modelSel.value = S.modelKey;
      return m;
    }).catch(function () { return null; });

    setTimeout(function () {
      if (/[?&]nomodel=1/.test(location.search)) { if (el.modelBadge) el.modelBadge.textContent = '模型按需加载'; return; }
      manifestReady.then(function () { return ensureModel(); }).then(function (info) {
        if (S.locate) say('模型 ' + info.name + ' 就绪 · AI 自动定位已开');
      }).catch(function (e) {
        if (SealAI.status().ready) return;        // 并发加载失败但模型其实已就绪：不当成失败
        el.modelBadge.textContent = '模型未加载';
        el.modelBadge.className = 'badge';
        S.locate = false;
        syncControls();
        toast('模型没能加载（' + e.message + '），先用经典算法，模型只影响自动定位', 'err');
      });
    }, 40);

    // 演示/自检：?demo=<图片地址>&locate=1
    var qs = new URLSearchParams(location.search);
    if (qs.get('rebuild') === '1') setTimeout(function () {
      if (qs.get('rbtext')) el.rbText.value = qs.get('rbtext');
      if (qs.get('rbsub')) el.rbSub.value = qs.get('rbsub');
      if (qs.get('rbno')) el.rbNo.value = qs.get('rbno');
      openRebuild();
    }, 120);
    var demo = qs.get('demo');
    if (qs.get('roi') === '0') { S.roiRefine = false; syncControls(); }
    if (qs.get('locate') === '0') { S.locate = false; syncControls(); }
    if (qs.get('split') === '0') { S.splitMulti = false; syncControls(); }
    if (qs.get('deskew') === '0') { S.autoDeskew = false; syncControls(); }
    if (qs.get('slide') === '1') { S.aiSlide = true; syncControls(); }
    if (demo) {
      if (qs.get('locate') === '1') { S.locate = true; syncControls(); }
      var demoPreset = qs.get('preset');
      fetch(demo).then(function (r) { return r.blob(); }).then(function (b) {
        var name = demo.split('/').pop() || 'demo.png';
        addFiles([new File([b], name, { type: b.type || 'image/png' })]);
        // 演示 / 分享链接指定的预设：加图后再锁定，避免被「自动预设」覆盖
        if (demoPreset && PRESETS[demoPreset]) {
          S.presetManual = true; S.rec = null;
          S.smartfix = (demoPreset === 'smartfix');
          S.opts = optsForPreset(demoPreset, S.opts.colorMode);
          S.preset = demoPreset;
          syncControls();
        }
        setTimeout(processActive, 260);
      }).catch(function (e) { toast('演示图加载失败：' + e.message, 'err'); });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();









