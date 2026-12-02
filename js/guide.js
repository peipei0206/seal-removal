/* 新手引导：逐步高亮真实控件 + 讲清每个功能点
 * 用法：SealGuide.open(0) 从第一步开始；SealGuide.open(4) 直接跳到「一键预设」那一档。
 * 每个卡片标题旁的「?」会带 data-guide 索引，点了直接跳到对应步。
 */
(function () {
  'use strict';

  var STEPS = [
    {
      sel: '#stageBody',
      title: '① 把章图放进来',
      desc: '直接把图片拖进中间这块画布区，或者点一下这里选择文件；也支持 Ctrl+V 粘贴截图。',
      tips: ['支持 JPG / PNG / WebP，一次可以选多张', '手头有扫描件、翻拍照片都能用', '全程在你自己的浏览器里算，图片不上传']
    },
    {
      sel: '.col-files',
      title: '② 左边是文件队列',
      desc: '拖进来的图会排在这里，每张一张卡片，点哪张就处理哪张；缩略图上会标「已处理 / 未载入」。',
      tips: ['「全部处理」= 队列里所有图按当前参数各跑一遍', '「打包 ZIP」= 把所有结果和透明 PNG 一起下下来', '这两个按钮就在队列底部，一次搞定整批']
    },
    {
      sel: '#viewTabs',
      title: '③ 三个视图看清楚发生了什么',
      desc: '「结果」是抠出来的成品；「原图」看纸上的原件；「蒙版」只看每根笔画的浓淡分量。',
      tips: ['蒙版里笔画发灰 = 这块墨淡，必要时去「淡墨提实」加一点', '蒙版里出现孤立小点 = 纸面杂点，去「去杂点」加一点']
    },
    {
      sel: '#autoCard',
      title: '④ 四个批量开关，默认都开着',
      desc: '右侧「自动处理」卡片里，点一下切换开 / 关，变红就是开着。',
      tips: ['自动收框：先按墨迹把章裁紧再抠，抠得更准也更快', '一页多章：一张纸上几枚章，自动拆成几个结果', '自动摆正：整页歪着拍，按正文角度把章转正', '自动预设：逐图按章的样子挑预设（见下一步）']
    },
    {
      sel: '#presetRow',
      title: '⑤ 一键预设：11 档按章的样子选',
      desc: '右边这一栏。搞不清选哪个就留着「自动预设」开着，它会逐图给建议并标出推荐的那一档。',
      tips: ['忠实去底：源图够清楚，只想去纸底、1:1 保原样（编号不会被削淡）', '标准透明：干净红章贴进文档，WPS 那种纯色实心效果', '质感清晰：要保留印泥的半透明质感', '淡章加重：墨太淡、笔画要断', '压在黑字上：章盖在正文上，只要红墨', '自动匹配：交给工具按图自动挑一档', '极限救章：斑驳/褪色老章，把淡环断字拉浓拉实', '断环缝合：圆环缺了几段，沿圆补回成完整圈', '保真补章：字清楚但环断/带墨团，在忠实去底上补环补星、字不变形', '重糊高清：手机拍照带灰阴影，压掉阴影只留鲜红印墨', '保真实心章：一键出干净实心红章（数字编号也完整，不啃字）']
    },
    {
      sel: '.sl-group',
      title: '⑥ 高级设置：只动你看到的那一项',
      desc: '这一栏默认折叠着，点开标题才展开。预设已经选对了就别再动，先看「蒙版」判断问题再调。',
      tips: ['灵敏度：往大更吃淡墨，往小更少纸雾', '淡墨提实：把半透明的淡笔画拉实，老章往右', '边缘过渡：越大边缘越柔，放大不锯齿', '边缘收锋：砍掉外沿一圈糊边，字不虚胖', '下面的「细节修正」里还有断线连接、去杂点、笔画保真等'],
      before: function () { var d = document.getElementById('adjustCard'); if (d && !d.open) d.open = true; }
    },
    {
      sel: '#colorSeg',
      title: '⑦ 印色：红 / 蓝 / 自动',
      desc: '「自动」按墨色判断红章还是蓝章；确定是蓝章就点「蓝章」。想保留原印色不归一化，把下面的「印色归一化」拉回 0，或直接用「忠实去底」预设。',
      tips: ['「印色归一化」拉高 = 统一成标准红（电子章观感）', '拉 0 = 保留原印色，适合存档比对', '目标色可以在下面那个色块里改']
    },
    {
      sel: '#engineSeg',
      title: '⑧ 抠图引擎：经典算法 vs 模型分割',
      desc: '这一栏默认折叠着，点开「抠图引擎（进阶）」就能切。',
      tips: ['经典算法：细线、编号最稳也最快，默认就是它', '模型分割：自训 SealNet，糊图、淡章、偏色更抗噪，单张约 0.7 秒', '清晰章别用模型分割，编号会比原件糊一点'],
      before: function () { var d = document.getElementById('engineCard'); if (d && !d.open) d.open = true; }
    },
    {
      sel: '#btnDownload',
      title: '⑨ 导出：先定尺寸再下载',
      desc: '左边下拉选输出分辨率，右边「下载透明 PNG」按当前参数重算一遍再出图。',
      tips: ['原图分辨率 = 不缩，最大', '40mm / 42mm 标准 = 印章国标尺寸，贴文档最合适', '「蒙版」单独导出黑白蒙版；「按文字重建」用于源图太碎、补不回来的章', '结果不满意先别下载，回上一步换预设再跑']
    },
    {
      sel: '#toolRail',
      title: '⑩ 收尾修补：画笔 / 橡皮 / 撤销',
      desc: '画布左边这条竖排按键。抠完还剩几个红点、缺一小段笔画，就在「结果」视图里自己动手补——笔迹会跟着导出一起带走。',
      tips: ['画笔：按住左键画上印泥，颜色跟「印章颜色」一致', '橡皮：按住左键涂掉多余的红点、杂边，涂过的地方变透明', '撤销：撤掉最后一笔，画错了不用整张重跑', '比笔头可以拖左侧那条小滑块；40mm 实尺下不下笔，先切「自适应」', '鼠标停在按钮上会出说明，不用记']
    }
  ];

  var elGuide, elHole, elPop, elStep, elTitle, elDesc, elTip, elPrev, elNext, elNever;
  var elList, elRows;
  var idx = 0, curTarget = null, opened = false;

  function q(s) { return document.querySelector(s); }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  function loadDone() {
    try { return localStorage.getItem('sealGuideDone') === '1'; } catch (e) { return false; }
  }
  function saveDone() {
    try { localStorage.setItem('sealGuideDone', '1'); } catch (e) {}
  }

  function box(rect) {
    elHole.style.left = rect.left - 6 + 'px';
    elHole.style.top = rect.top - 6 + 'px';
    elHole.style.width = rect.width + 12 + 'px';
    elHole.style.height = rect.height + 12 + 'px';
  }

  function place(rect) {
    var pw = elPop.offsetWidth, ph = elPop.offsetHeight;
    var vw = window.innerWidth, vh = window.innerHeight;
    var gap = 14;
    var left, top;
    // 优先放右侧，放不下放左侧，再不行放下方 / 上方
    if (rect.right + gap + pw + 12 <= vw) {
      left = rect.right + gap; top = rect.top;
    } else if (rect.left - gap - pw - 12 >= 0) {
      left = rect.left - gap - pw; top = rect.top;
    } else if (rect.bottom + gap + ph + 12 <= vh) {
      left = rect.left; top = rect.bottom + gap;
    } else {
      left = rect.left; top = Math.max(12, rect.top - gap - ph);
    }
    top = clamp(top, 12, Math.max(12, vh - ph - 12));
    left = clamp(left, 12, Math.max(12, vw - pw - 12));
    elPop.style.left = left + 'px';
    elPop.style.top = top + 'px';
  }

  function show(i, opts) {
    opts = opts || {};
    if (i < 0) i = 0;
    if (i >= STEPS.length) { close(); return; }
    var st = STEPS[i];
    // 有些步骤要先展开折叠面板才看得见
    if (typeof st.before === 'function') { try { st.before(); } catch (e) {} }
    var t = q(st.sel);
    if (!t) { show(i + 1, opts); return; }

    idx = i; opened = true;
    elGuide.classList.add('show');
    elGuide.setAttribute('aria-hidden', 'false');
    elStep.textContent = '第 ' + (i + 1) + ' / ' + STEPS.length + ' 步';
    elTitle.textContent = st.title;
    elDesc.textContent = st.desc;
    elTip.innerHTML = (st.tips || []).map(function (x) { return '<div><i>•</i>' + x + '</div>'; }).join('');
    elPrev.style.visibility = i === 0 ? 'hidden' : 'visible';
    elNext.textContent = i === STEPS.length - 1 ? '完成了' : '下一步';

    // 滚动到可见（长面板里的元素可能被折叠在下面）
    try {
      var r0 = t.getBoundingClientRect();
      if (r0.top < 60 || r0.bottom > window.innerHeight - 20) {
        t.scrollIntoView({ block: 'center', behavior: opts.instant ? 'auto' : 'smooth' });
      }
    } catch (e) {}

    setTimeout(function () {
      curTarget = t;
      var r = t.getBoundingClientRect();
      box(r); place(r);
      elPop.classList.add('in');
    }, opts.instant ? 0 : 260);
  }

  function next() {
    if (idx >= STEPS.length - 1) { if (elNever.checked) saveDone(); close(true); return; }
    elPop.classList.remove('in');
    setTimeout(function () { show(idx + 1, { instant: true }); }, 60);
  }
  function prev() {
    if (idx <= 0) return;
    elPop.classList.remove('in');
    setTimeout(function () { show(idx - 1, { instant: true }); }, 60);
  }

  function close(done) {
    opened = false;
    elGuide.classList.remove('show');
    elGuide.setAttribute('aria-hidden', 'true');
    elPop.classList.remove('in');
    if (done || elNever.checked) saveDone();
  }

  function repaint() {
    if (!opened || !curTarget) return;
    var r = curTarget.getBoundingClientRect();
    box(r); place(r);
  }

  /* ---------------- 全部功能清单 ----------------- */
  function fillRows() {
    elRows.innerHTML = STEPS.map(function (s, i) {
      return '<li data-i="' + i + '"><b>' + s.title.replace(/^[①-⑳]\s*/, '') + '</b>' +
        '<span>' + (s.tips && s.tips[0] ? s.tips[0] : s.desc) + '</span></li>';
    }).join('');
  }

  function openList() {
    fillRows();
    elList.classList.add('show');
  }
  function closeList() { elList.classList.remove('show'); }

  function openPop(i, opts) { show(i, opts || {}); }

  function init() {
    elGuide = q('#guide');
    elList = q('#guideListBox');
    if (!elGuide) return;

    elHole = q('.guide-hole');
    elPop = q('.guide-pop');
    elStep = q('#guideStep');
    elTitle = q('#guideTitle');
    elDesc = q('#guideDesc');
    elTip = q('#guideTip');
    elPrev = q('#guidePrev');
    elNext = q('#guideNext');
    elNever = q('#guideNever');
    elRows = q('#guideRows');

    elNext.addEventListener('click', next);
    elPrev.addEventListener('click', prev);
    q('#guideClose').addEventListener('click', function () { close(false); });
    q('#guideList').addEventListener('click', openList);
    q('#guideListClose').addEventListener('click', closeList);
    q('#guideListBox .guide-mask').addEventListener('click', closeList);

    elRows.addEventListener('click', function (e) {
      var li = e.target.closest ? e.target.closest('li') : null;
      if (!li) return;
      var i = parseInt(li.dataset.i, 10);
      closeList();
      show(i, { instant: true });
    });

    // 点遮罩不关（避免误关），Esc 关闭
    document.addEventListener('keydown', function (e) {
      if (!opened) return;
      if (e.key === 'Escape') close(false);
      else if (e.key === 'ArrowRight' || e.key === 'Enter') next();
      else if (e.key === 'ArrowLeft') prev();
    });
    window.addEventListener('resize', repaint);
    window.addEventListener('scroll', repaint, true);

    // 卡片标题上的「?」：跳到对应的那一步
    document.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.hdot') : null;
      if (!b) return;
      e.preventDefault(); e.stopPropagation();
      show(parseInt(b.dataset.guide, 10) || 0, { instant: true });
    });

    // 首次进来自动弹一次（用户勾了「不再自动弹出」或已有图就不弹）
    if (!loadDone()) {
      setTimeout(function () {
        if (!opened && !document.querySelector('#stageBody .thumb, #thumbList li')) show(0, { instant: true });
      }, 1200);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.SealGuide = {
    open: function (i) { show(i || 0, { instant: true }); },
    list: openList,
    close: close,
    steps: STEPS
  };
})();
