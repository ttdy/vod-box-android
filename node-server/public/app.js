(function () {
  'use strict';

  const state = {
    sources: [],
    src: '',
    cats: [],
    cat: '',
    kw: '',
    page: 1,
    total: 0,
    list: [],
    loading: false,
    hasMore: true,
    mode: 'browse',
    detail: null,
    plays: [],
    actFrom: 0,
    actEp: -1,
  };

  const $ = (s) => document.querySelector(s);

  // 远程配置轮询状态：内置源先显示，远程就绪后再按需替换
  let cfgReady = false, cfgVersion = 0, cfgTries = 0, cfgPollTimer = null, cfgPendingReload = false;

  const PRO_MODE = /^\/aaa(\/|$)/.test(location.pathname);
  const MODE_SUFFIX = PRO_MODE ? '_pro' : '';          // 普通区/高级区数据分开
  // 按源屏蔽分类：源配置里的 blockCats 数组（分类名或 id），命中的分类不在分类栏显示
  function currentBlockCats() {
    const s = state.sources && state.sources.find((x) => x.key === state.src);
    return (s && s.blockCats) || [];
  }
  function isBlockedCat(name, id) {
    const list = currentBlockCats();
    if (!list.length) return false;
    const n = String(name || ''), i = String(id || '');
    return list.some((x) => x === n || x === i);
  }
  const SRC_KEY = 'vb_src' + MODE_SUFFIX;
  state.src = localStorage.getItem(SRC_KEY) || '';
  const HISTORY_KEY = 'vb_history_v1' + MODE_SUFFIX;
  const FAV_KEY = 'vb_favorites_v1' + MODE_SUFFIX;
  const API_QM = PRO_MODE ? '&mode=pro&pwd=' + encodeURIComponent(localStorage.getItem('vb_pro_pwd') || '') : '';
  const API_Q0 = PRO_MODE ? '?mode=pro&pwd=' + encodeURIComponent(localStorage.getItem('vb_pro_pwd') || '') : '';

  async function apiFetch(url) {
    const r = await fetch(url);
    if (r.status === 403 && PRO_MODE) {
      if (localStorage.getItem('vb_pro_ok')) {
        localStorage.removeItem('vb_pro_ok');
        localStorage.removeItem('vb_pro_pwd');
        location.reload();
      }
      throw new Error('访问密码错误');
    }
    if (!r.ok) throw new Error('bad');
    return r.json();
  }


  if (PRO_MODE && !localStorage.getItem('vb_pro_ok')) {
    const ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.85);display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif';
    ov.innerHTML =
      '<div style="background:#fff;border-radius:12px;padding:28px 24px;width:min(300px,84vw);text-align:center">' +
      '<div style="font-size:18px;font-weight:700;margin-bottom:16px;color:#222">高级模式</div>' +
      '<input type="password" placeholder="请输入访问密码" style="width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #ccc;border-radius:8px;font-size:15px;outline:none;margin-bottom:14px">' +
      '<div style="font-size:13px;color:#e53935;height:18px;margin-bottom:6px"></div>' +
      '<button style="width:100%;padding:10px 0;border:0;border-radius:8px;background:#1a73e8;color:#fff;font-size:15px;cursor:pointer">进入</button>' +
      '</div>';
    document.body.appendChild(ov);
    const input = ov.querySelector('input');
    const tip = ov.querySelector('div[style*="e53935"]');
    const btn = ov.querySelector('button');
    const enter = async () => {
      if (btn.disabled) return;
      const p = input.value.trim();
      if (!p) return;
      btn.disabled = true;
      btn.textContent = '验证中…';
      try {
        const r = await fetch('/api/procheck?pwd=' + encodeURIComponent(p));
        if (r.ok) {
          localStorage.setItem('vb_pro_ok', '1');
          localStorage.setItem('vb_pro_pwd', p);
          location.reload();
          return;
        }
      } catch (e) {}
      btn.disabled = false;
      btn.textContent = '进入';
      tip.textContent = '密码错误，请重试';
      input.value = '';
      input.focus();
    };
    btn.onclick = enter;
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') enter(); });
    input.focus();
  }

  const video = $('#video');

  // 快进：直播流按 seekable 范围夹取，点播按总时长夹取，避免越界
  function skipBy(sec) {
    if (!video || !isFinite(sec) || sec <= 0) return;
    const dur = video.duration;
    let target = video.currentTime + sec;
    if (isFinite(dur) && dur > 0) {
      target = Math.min(target, Math.max(0, dur - 0.25));
    } else if (video.seekable && video.seekable.length) {
      const end = video.seekable.end(video.seekable.length - 1);
      if (isFinite(end) && end > 0) target = Math.min(target, Math.max(0, end - 0.25));
    }
    try { video.currentTime = Math.max(0, target); } catch (e) {}
  }

  // ---------- 常驻倍速：0.5 / 1 / 2 / 3（长按加速结束后回到这里选的倍速）----------
  const RATE_KEY = 'vb_rate' + MODE_SUFFIX;
  const RATE_VALUES = [0.5, 1, 2, 3];
  let baseRate = 1;
  try {
    const saved = parseFloat(localStorage.getItem(RATE_KEY));
    if (RATE_VALUES.indexOf(saved) >= 0) baseRate = saved;
  } catch (e) {}
  const rateBtn = document.getElementById('rateBtn');
  const rateMenu = document.getElementById('rateMenu');
  function applyBaseRate() {
    try { video.playbackRate = baseRate; } catch (e) {}
    if (rateBtn) rateBtn.textContent = baseRate + '×';
    if (rateMenu) {
      rateMenu.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('on', parseFloat(b.dataset.rate) === baseRate);
      });
    }
  }
  function setBaseRate(v) {
    if (RATE_VALUES.indexOf(v) < 0) return;
    baseRate = v;
    try { localStorage.setItem(RATE_KEY, String(v)); } catch (e) {}
    applyBaseRate();
  }
  // 倍速按钮默认隐藏：点一下画面才出现，一段时间无操作自动收起
  let rateHideTimer = null;
  function hideRateUi() {
    if (rateHideTimer) { clearTimeout(rateHideTimer); rateHideTimer = null; }
    if (rateMenu) rateMenu.hidden = true;
    if (rateBtn) rateBtn.classList.remove('show');
    const fb = document.getElementById('fsBtn');
    if (fb) fb.classList.remove('show');
  }
  function showRateUi() {
    if (!rateBtn) return;
    rateBtn.classList.add('show');
    const fb = document.getElementById('fsBtn');
    if (fb) fb.classList.add('show');
    if (rateHideTimer) clearTimeout(rateHideTimer);
    rateHideTimer = setTimeout(hideRateUi, 4000);
  }
  // 轻点画面时同时唤醒原生控制条（进度条），与倍速按钮一起出现
  function wakeControls() {
    try {
      video.controls = false;
      void video.offsetWidth;
      video.controls = true;
    } catch (e) {}
  }
  if (rateBtn && rateMenu) {
    rateBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      rateMenu.hidden = !rateMenu.hidden;
      if (!rateMenu.hidden) showRateUi();
      else hideRateUi();
    });
    rateMenu.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        setBaseRate(parseFloat(b.dataset.rate));
        hideRateUi();
      });
    });
    document.addEventListener('click', (e) => {
      if (!rateBtn.classList.contains('show')) return;
      if (rateMenu.contains(e.target) || rateBtn.contains(e.target)) return;
      if (e.target && e.target.closest && e.target.closest('.player-wrap')) return;
      hideRateUi();
    });
    applyBaseRate();
  }

  // ---------- 页面内全屏（兼容系统控制条的全屏按钮）+ 亮度/音量手势 ----------
  const playerWrap = document.querySelector('.player-wrap');
  const fsBtn = document.getElementById('fsBtn');
  const fsHost = (typeof window.VodBoxFullscreen !== 'undefined') ? window.VodBoxFullscreen : null;
  let fsState = false;

  function fsCall(name, arg) {
    try {
      if (!fsHost || typeof fsHost[name] !== 'function') return null;
      return (arguments.length > 1) ? fsHost[name](arg) : fsHost[name]();
    } catch (e) {}
    return null;
  }
  function videoLandscape() {
    const w = video.videoWidth || 0, h = video.videoHeight || 0;
    if (!w || !h) return -1;
    return w > h ? 1 : 0;
  }
  function enterFs() {
    if (fsState) return;
    fsState = true;
    if (playerWrap) playerWrap.classList.add('fs');
    fsCall('enter', videoLandscape());
    if (fsBtn) fsBtn.textContent = '退出';
  }
  function exitFs() {
    if (!fsState) return;
    fsState = false;
    if (playerWrap) playerWrap.classList.remove('fs');
    fsCall('exit');
    if (fsBtn) fsBtn.textContent = '全屏';
  }
  function toggleFs() { fsState ? exitFs() : enterFs(); }
  // 供原生 onShowCustomView / 返回键调用
  window.__vbToggleFs = toggleFs;
  window.__vbExitFs = exitFs;
  if (fsBtn) {
    // 全屏按钮与倍速按钮一起，由点击画面控制显隐（不再播放时常驻）
    fsBtn.addEventListener('click', toggleFs);
  }

  // ---------- 播放手势：左右滑动快进/快退；全屏下左半屏调亮度、右半屏调音量 ----------
  (function () {
    const wrap = playerWrap || document.querySelector('.player-wrap');
    if (!wrap) return;
    const tip = document.createElement('div');
    tip.className = 'seek-tip';
    tip.style.display = 'none';
    wrap.appendChild(tip);
    const hud = document.createElement('div');
    hud.className = 'fs-hud';
    hud.style.display = 'none';
    wrap.appendChild(hud);

    let g = null;
    let hideTimer = null;
    let speedTimer = null;
    let speeding = false;
    function flash(el, text) {
      el.textContent = text;
      el.style.display = 'block';
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(() => { tip.style.display = 'none'; hud.style.display = 'none'; }, 700);
    }
    function clearSpeedTimer() {
      if (speedTimer) { clearTimeout(speedTimer); speedTimer = null; }
    }
    function startSpeed() {
      speedTimer = null;
      if (!g || g.mode) return;
      if (video.paused) return;
      g.mode = 'speed';
      speeding = true;
      try { video.playbackRate = 3; } catch (e) {}
      if (hideTimer) clearTimeout(hideTimer);
      hud.textContent = '3× 快进';
      hud.style.display = 'block';
      tip.style.display = 'none';
    }
    function stopSpeed() {
      clearSpeedTimer();
      if (!speeding) return;
      speeding = false;
      applyBaseRate();
    }
    // 原生控件切换倍速后同步按钮与记忆值，长按加速期间忽略
    video.addEventListener('ratechange', () => {
      if (speeding) return;
      const r = video.playbackRate;
      if (RATE_VALUES.indexOf(r) < 0) return;
      if (r === baseRate) return;
      baseRate = r;
      try { localStorage.setItem(RATE_KEY, String(r)); } catch (e) {}
      if (rateBtn) rateBtn.textContent = r + '×';
      if (rateMenu) {
        rateMenu.querySelectorAll('button').forEach((b) => {
          b.classList.toggle('on', parseFloat(b.dataset.rate) === r);
        });
      }
    });

    video.addEventListener('contextmenu', (e) => { e.preventDefault(); });
    video.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) { clearSpeedTimer(); g = null; return; }
      const t = e.touches[0];
      const r = video.getBoundingClientRect();
      // 底部 52px 让给原生控制条，避免误触
      if (t.clientY > r.bottom - 52) { clearSpeedTimer(); g = null; return; }
      stopSpeed();
      g = { x: t.clientX, y: t.clientY, mode: null, zone: null, base: video.currentTime, startVal: 0 };
      speedTimer = setTimeout(startSpeed, 400);
    }, { passive: true });

    video.addEventListener('touchmove', (e) => {
      if (!g) return;
      if (g.mode === 'speed') return;
      const t = e.touches[0];
      const dx = t.clientX - g.x;
      const dy = t.clientY - g.y;
      if (g.mode === null) {
        if (Math.abs(dx) < 14 && Math.abs(dy) < 14) return;
        clearSpeedTimer();
        if (Math.abs(dx) >= Math.abs(dy)) {
          if (!isFinite(video.duration) || video.duration <= 0) { g = null; return; }
          g.mode = 'seek';
        } else {
          // 竖向滑动只在全屏生效，非全屏时留给页面滚动
          if (!fsState) { g = null; return; }
          const r = video.getBoundingClientRect();
          g.zone = (g.x < r.left + r.width / 2) ? 'brightness' : 'volume';
          const v = (g.zone === 'brightness') ? fsCall('getBrightness') : fsCall('getVolume');
          g.startVal = (typeof v === 'number' && v >= 0) ? v : (g.zone === 'brightness' ? 0.5 : 50);
          g.mode = 'adjust';
        }
      }
      if (g.mode === 'seek') {
        if (e.cancelable) e.preventDefault();
        const dur = video.duration || 1;
        const w = wrap.clientWidth || video.clientWidth || 360;
        const sec = Math.max(0, Math.min(dur, g.base + dur * dx / w));
        if (isFinite(sec)) {
          // 拖动中只预览目标时间，松手才真正跳转，避免一次拖动触发几十次 seek 请求
          g.seekTarget = sec;
          flash(tip, '跳到 ' + fmtTime(sec) + ' / ' + fmtTime(dur));
        }
      } else if (g.mode === 'adjust') {
        if (e.cancelable) e.preventDefault();
        const H = wrap.clientHeight || video.clientHeight || 640;
        const delta = -dy / H;
        if (g.zone === 'brightness') {
          const v = Math.max(0, Math.min(1, g.startVal + delta));
          fsCall('setBrightness', v);
          flash(hud, '亮度 ' + Math.round(v * 100) + '%');
        } else {
          const p = Math.max(0, Math.min(100, g.startVal + delta * 100));
          fsCall('setVolume', Math.round(p));
          flash(hud, '音量 ' + Math.round(p) + '%');
        }
      }
    }, { passive: false });

    const end = (allowTap) => {
      const wasSpeed = g && g.mode === 'speed';
      const isTap = allowTap && g && !g.mode && !wasSpeed;
      const seekTarget = g && g.mode === 'seek' ? g.seekTarget : null;
      stopSpeed();
      if (!g) return;
      g = null;
      // 松手后才真正跳转，整段拖动只产生 1 次 seek
      if (seekTarget != null && isFinite(seekTarget)) {
        try { video.currentTime = seekTarget; } catch (err) {}
      }
      // 轻点画面（非滑动、非长按加速）：倍速按钮与原生进度条同时出现
      if (isTap) { showRateUi(); wakeControls(); }
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(() => { tip.style.display = 'none'; hud.style.display = 'none'; }, wasSpeed ? 200 : 700);
    };
    video.addEventListener('touchend', () => end(true));
    video.addEventListener('touchcancel', () => end(false));
    // 桌面端鼠标点击画面：同样唤出倍速按钮与原生进度条
    video.addEventListener('pointerup', (e) => {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      showRateUi();
      wakeControls();
    });

  })();
  let hls = null;
  let resumePending = 0;   // 需要恢复的目标秒数
  let resumeTries = 0;     // 已尝试恢复的次数
  let lastSave = 0;
  let saveTimer = null;
  // 顶部切换：普通区 / 高级区(/aaa)
  const proToggle = document.getElementById('proToggle');
  if (proToggle) {
    proToggle.textContent = PRO_MODE ? '普通' : '高级';
    proToggle.addEventListener('click', () => { location.href = PRO_MODE ? '/' : '/aaa'; });
  }

  const views = { home: $('#home'), detail: $('#detail'), history: $('#history'), favorites: $('#favorites') };

  // ---------- 历史 ----------
  function loadHistory() {
    try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch (e) { return []; }
  }
  function saveHistoryList(list, touchSync) {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 30)));
    if (touchSync !== false) { try { localStorage.setItem('vb_sync_mt', String(Date.now())); } catch (e) { } }
  }
  function addHistory(rec) {
    const list = loadHistory().filter((h) => !(h.id === rec.id && h.src === rec.src && h.epIndex === rec.epIndex));
    list.unshift(Object.assign({ updatedAt: Date.now() }, rec));
    saveHistoryList(list);
  }
  function updateHistoryProgress(id, src, epIndex, time, duration) {
    const list = loadHistory();
    const it = list.find((h) => h.id === id && h.src === src && h.epIndex === epIndex);
    if (it) {
      const t = Math.round(time), d = Math.round(duration);
      if (it.time === t && it.duration === d) return;
      it.time = t;
      it.duration = d;
      it.updatedAt = Date.now();
      saveHistoryList(list, false);
    }
  }
  function findHistory(id, src) {
    const list = loadHistory().filter((h) => h.id === id && h.src === src);
    return list.length ? list[0] : null;
  }

  // ---------- 收藏 ----------
  function loadFavorites() {
    try { return JSON.parse(localStorage.getItem(FAV_KEY) || '[]'); } catch (e) { return []; }
  }
  function saveFavorites(list) {
    localStorage.setItem(FAV_KEY, JSON.stringify(list.slice(0, 100)));
    try { localStorage.setItem('vb_sync_mt', String(Date.now())); } catch (e) { }
  }
  function isFavorited(id, src) {
    return loadFavorites().some((f) => f.id === id && f.src === src);
  }
  function addFavorite(rec) {
    const list = loadFavorites().filter((f) => !(f.id === rec.id && f.src === rec.src));
    list.unshift(Object.assign({ addedAt: Date.now() }, rec));
    saveFavorites(list);
  }
  function removeFavorite(id, src) {
    saveFavorites(loadFavorites().filter((f) => !(f.id === id && f.src === src)));
  }

  // ---------- 视图 ----------
  let curView = null;          // 当前视图(home/history/detail)
  let detailNav = false;       // 详情页是否已压入浏览器历史
  let prevDetailView = null;   // 进入详情前的视图，供返回键回退

  function showView(name) {
    if (name !== 'detail') stopPlayback();
    curView = name;
    Object.keys(views).forEach((k) => views[k].classList.toggle('active', k === name));
  }

  // 手机/浏览器返回键：从播放页(详情)回到进入前的页面
  window.addEventListener('popstate', () => {
    if (detailNav) {
      detailNav = false;
      if (prevDetailView === 'history') {
        renderHistory();
        showView('history');
      } else {
        showView('home');
        renderGrid(state.list);
      }
    }
  });

  function stopPlayback() {
    destroyHls();
    try { video.pause(); } catch (e) {}
    video.removeAttribute('src');
    video.load();
    state.actEp = -1;
    resumePending = 0;
    $('#playerTip').classList.add('hide');
  }

  // ---------- 首页 ----------
  // 源列表采用「内置先出、远程后到再替换」：首屏不等远程，远程就绪且源集合有变化时才刷新
  function sourcesSig(list) {
    return (list || []).map((s) => s.key + '|' + s.name + '|' + s.format).join(';');
  }

  function renderSourceSelect() {
    const sel = $('#srcSel');
    sel.innerHTML = state.sources.map((s) => `<option value="${s.key}">${s.name}</option>`).join('');
    if (state.sources.length && !state.sources.find((x) => x.key === state.src)) {
      state.src = state.sources[0].key;
      localStorage.setItem(SRC_KEY, state.src);
    }
    sel.value = state.src;
  }

  async function loadSources() {
    // 先记配置状态再取源列表：保证 cfgVersion 不高于实际列表版本，远程恰好在此刻就绪也能被轮询补上
    try {
      const cfg = await apiFetch('/api/config');
      cfgVersion = cfg.version || 0;
      cfgReady = !!cfg.ready;
    } catch (e) {}
    try {
      state.sources = await apiFetch('/api/sources' + API_Q0);
    } catch (e) {
      state.sources = [];
    }
    renderSourceSelect();
    // 远程未就绪时轮询（未就绪 1.5 秒一次，最多约 30 秒；就绪后 60 秒一次感知后续变更）
    pollRemoteConfig();
  }

  // 远程配置变更后：源集合真变了才重载首页，避免无谓闪烁
  async function refreshSourcesFromRemote() {
    const before = sourcesSig(state.sources);
    let list;
    try { list = await apiFetch('/api/sources' + API_Q0); } catch (e) { return; }
    state.sources = list;
    renderSourceSelect();
    loadCats();
    // 源集合真变了才刷新首页；正在加载中则记为待刷新，等当前请求结束后补一次
    if (sourcesSig(list) !== before && (curView === null || curView === 'home')) {
      if (state.mode === 'browse' && !state.loading) {
        state.cat = ''; state.kw = ''; $('#kw').value = '';
        resetAndLoad();
      } else if (state.mode === 'browse') {
        cfgPendingReload = true;
      }
    }
  }

  function pollRemoteConfig() {
    if (cfgPollTimer) return;
    const delay = cfgReady ? 60000 : 1500;
    cfgPollTimer = setTimeout(async () => {
      cfgPollTimer = null;
      let cfg = null;
      try { cfg = await apiFetch('/api/config'); } catch (e) {}
      if (!cfg) {
        if (cfgReady || ++cfgTries <= 20) pollRemoteConfig();
        return;
      }
      if (!cfg.ready) {
        if (!cfgReady) { if (++cfgTries <= 20) pollRemoteConfig(); }
        else pollRemoteConfig();
        return;
      }
      cfgTries = 0;
      cfgReady = true;
      // 版本变了就重拉源；refreshSourcesFromRemote 内部会比对签名，源集合没变不会重载列表
      if ((cfg.version || 0) !== cfgVersion) {
        cfgVersion = cfg.version || 0;
        refreshSourcesFromRemote();
      }
      pollRemoteConfig();
    }, delay);
  }

  function loadCats() {
    const s = state.sources.find((x) => x.key === state.src);
    let cats = (s && s.cats) || [];
    const map = new Map();
    cats.forEach((c) => { if (!isBlockedCat(c.name, c.id)) map.set(String(c.id), c.name); });
    state.cats = Array.from(map.entries()).map(([id, name]) => ({ id, name }));
    renderCats();
  }

  function renderCats() {
    const box = $('#cats');
    box.innerHTML = `<button class="${state.cat === '' ? 'on' : ''}" data-cat="">全部</button>` +
      state.cats.map((c) => `<button class="${String(state.cat) === String(c.id) ? 'on' : ''}" data-cat="${c.id}">${c.name}</button>`).join('');
    box.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        state.cat = b.dataset.cat;
        state.kw = ''; $('#kw').value = '';
        renderCats();
        resetAndLoad();
      });
    });
  }

  function mergeCatsFromList(list) {
    if (!list || !list.length) return;
    const map = new Map(state.cats.map((c) => [String(c.id), c.name]));
    let changed = false;
    list.forEach((v) => {
      if (v.type_id && v.type_name && !isBlockedCat(v.type_name, v.type_id) && !map.has(String(v.type_id))) {
        map.set(String(v.type_id), v.type_name);
        changed = true;
      }
    });
    if (changed) {
      state.cats = Array.from(map.entries()).map(([id, name]) => ({ id, name }));
      renderCats();
    }
  }

  async function fetchList(page, append) {
    if (state.loading) return;
    state.loading = true;
    const params = new URLSearchParams({ src: state.src, pg: page, limit: 24 });
    if (PRO_MODE) { params.set('mode', 'pro'); params.set('pwd', localStorage.getItem('vb_pro_pwd') || ''); }
    if (state.cat) params.set('t', state.cat);
    if (state.kw) params.set('wd', state.kw);
    try {
      const data = await apiFetch('/api/list?' + params.toString());
      state.total = data.total || 0;
      state.hasMore = data.page < data.pagecount;
      const list = data.list || [];
      if (append) state.list = state.list.concat(list);
      else { state.list = list; window.scrollTo(0, 0); }
      mergeCatsFromList(list);
      renderGrid(state.list);
    } catch (e) {
      state.hasMore = false;
      renderGrid(state.list);
    } finally {
      state.loading = false;
      renderMore();
      // 远程源在首屏加载途中到达时，这里补一次刷新，避免一直停在内置源
      if (cfgPendingReload && state.mode === 'browse') {
        cfgPendingReload = false;
        resetAndLoad();
      }
    }
  }

  function renderMore() {
    const btn = $('#moreBtn');
    btn.hidden = !state.hasMore;
    btn.disabled = state.loading;
    btn.textContent = state.loading ? '加载中…' : '加载更多';
    $('#empty').hidden = state.list.length > 0;
  }

  function resetAndLoad() {
    state.page = 1;
    state.hasMore = true;
    state.mode = 'browse';
    fetchList(1, false);
  }

  async function searchAll() {
    state.mode = 'search';
    state.loading = true;
    try {
      const data = await apiFetch('/api/search?wd=' + encodeURIComponent(state.kw) + API_QM);
      state.list = data.list || [];
      state.hasMore = false;
      renderGrid(state.list);
    } catch (e) {
      state.list = [];
      renderGrid(state.list);
    } finally {
      state.loading = false;
      renderMore();
    }
  }

  function posterUrl(u) {
    if (!u) return '';
    return '/api/img?u=' + encodeURIComponent(u);
  }

  function renderGrid(list) {
    const g = $('#grid');
    g.innerHTML = list.map((v) => {
      const meta = [v.vod_year, v.vod_area, v.type_name].filter(Boolean).join(' · ');
      const srcTag = v.src_name ? `<span class="src-tag">${escapeHtml(v.src_name)}</span>` : '';
      return `<div class="card" data-id="${v.vod_id}" data-src="${v.src_key || state.src || ''}" data-name="${escapeHtml(v.vod_name)}">
        <div class="poster">${srcTag}<img class="pimg"${v.vod_pic ? ` src="${posterUrl(v.vod_pic)}"` : ''} loading="lazy" alt="" onerror="this.remove()"></div>
        ${v.vod_remarks ? `<span class="badge">${escapeHtml(v.vod_remarks)}</span>` : ''}
        <div class="meta">
          <div class="name" title="${escapeHtml(v.vod_name)}">${escapeHtml(v.vod_name)}</div>
          ${meta ? `<div class="sub">${escapeHtml(meta)}</div>` : ''}
        </div>
      </div>`;
    }).join('');
    g.querySelectorAll('.card').forEach((el) => {
      el.addEventListener('click', () => openDetail(el.dataset.id, { play: true }, el.dataset.src || state.src));
    });
    lazyPosters(list);
  }

  // 首屏海报懒加载：列表先渲染，无图项按源批量请求 /api/poster 后回填，避免补图阻塞整页
  function lazyPosters(list) {
    const groups = new Map();
    list.forEach((v) => {
      if (v.vod_pic) return;
      const key = v.src_key || state.src;
      if (!key) return;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(v.vod_id);
    });
    groups.forEach((ids, key) => {
      const uniq = Array.from(new Set(ids)).slice(0, 60);
      if (!uniq.length) return;
      const params = new URLSearchParams({ src: key, ids: uniq.join(',') });
      if (PRO_MODE) { params.set('mode', 'pro'); params.set('pwd', localStorage.getItem('vb_pro_pwd') || ''); }
      apiFetch('/api/poster?' + params.toString()).then((map) => {
        if (!map || typeof map !== 'object') return;
        Object.keys(map).forEach((id) => {
          const sel = '.card[data-id="' + String(id).replace(/"/g, '') + '"][data-src="' + String(key).replace(/"/g, '') + '"]';
          const card = document.querySelector(sel);
          if (card) {
            const img = card.querySelector('img.pimg');
            if (img && !img.getAttribute('src')) img.src = posterUrl(map[id]);
          }
          list.forEach((v) => { if (String(v.vod_id) === String(id) && (v.src_key || state.src) === key) v.vod_pic = map[id]; });
        });
      }).catch(() => {});
    });
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  // ---------- 详情 ----------
  function parsePlays(v) {
    const froms = (v.vod_play_from || '').split('$$$').filter(Boolean);
    const urls = (v.vod_play_url || '').split('$$$').filter(Boolean);
    if (!froms.length) return [];
    const result = froms.map((f, i) => {
      const eps = (urls[i] || '').split('#').map((ep) => {
        const idx = ep.indexOf('$');
        if (idx < 0) return null;
        return { name: ep.slice(0, idx).trim(), url: ep.slice(idx + 1).trim() };
      }).filter((e) => e && e.url);
      return { from: f, eps };
    }).filter((s) => s.eps.length);
    result.sort((a, b) => {
      const am = /m3u8/i.test(a.from);
      const bm = /m3u8/i.test(b.from);
      return (bm ? 1 : 0) - (am ? 1 : 0);
    });
    return result.length ? result : [{ from: froms[0] || '线路', eps: [] }];
  }

  async function openDetail(id, auto = {}, src) {
    if (src) {
      state.src = src;
      $('#srcSel').value = src;
      localStorage.setItem(SRC_KEY, src);
    }
    if (curView !== 'detail') {
      prevDetailView = curView;
      detailNav = true;
      try { history.pushState({ vb: 'detail' }, '', location.href); } catch (e) {}
    }
    showView('detail');
    $('#dTitle').textContent = '加载中…';
    $('#dInfo').innerHTML = '';
    $('#epBlock').innerHTML = '';
    destroyHls();
    video.removeAttribute('src');
    video.load();
    $('#playerTip').classList.remove('hide');
    $('#playerTip').textContent = '加载影片信息…';
    try {
      const data = await apiFetch(`/api/detail?src=${state.src}&ids=${encodeURIComponent(id)}` + API_QM);
      if (!data.detail) throw new Error('no detail');
      state.detail = data.detail;
      state.plays = parsePlays(data.detail);
      state.actFrom = 0;
      state.actEp = -1;
      renderDetail();
      // 自动续播
      if (auto.play && state.plays.length) {
        const from = (auto.from >= 0 && auto.from < state.plays.length) ? auto.from : 0;
        if (state.plays[from].eps.length) {
          playEpisode(from, auto.epIndex >= 0 ? auto.epIndex : 0, auto.seek || 0, true);
        }
      }
    } catch (e) {
      $('#playerTip').textContent = '加载失败，请重试';
      $('#dTitle').textContent = '出错了';
    }
  }

  function renderDetail() {
    const v = state.detail;
    const h = findHistory(v.vod_id, state.src);
    $('#dTitle').textContent = v.vod_name;
    $('#dInfo').innerHTML = `
      <div class="row">
        <img class="poster-sm" src="${posterUrl(v.vod_pic)}" onerror="this.remove()">
        <div>
          <div class="tags">
            ${v.vod_year ? `<span>年份 <b>${escapeHtml(v.vod_year)}</b></span> &nbsp;` : ''}
            ${v.vod_area ? `<span>地区 <b>${escapeHtml(v.vod_area)}</b></span> &nbsp;` : ''}
            ${v.vod_remarks ? `<span>状态 <b>${escapeHtml(v.vod_remarks)}</b></span>` : ''}
          </div>
          <div class="tags">${v.vod_director ? `<span>导演 <b>${escapeHtml(v.vod_director)}</b></span>` : ''}</div>
          <div class="tags">${v.vod_actor ? `<span>主演 <b>${escapeHtml(v.vod_actor)}</b></span>` : ''}</div>
          ${v.vod_content ? `<div class="desc">${escapeHtml(v.vod_content)}</div>` : ''}
        </div>
      </div>`;
    renderEpBlock(h);
  }

  function renderEpBlock(h) {
    const box = $('#epBlock');
    if (!state.plays.length) { box.innerHTML = ''; updateEpNav(); return; }
    const faved = isFavorited(state.detail.vod_id, state.src);
    const srcBtns = state.plays.length > 1
      ? state.plays.map((p, i) =>
          `<button class="src-btn ${i === state.actFrom ? 'on' : ''}" data-from="${i}">${escapeHtml(p.from)}</button>`).join('')
      : '';
    const favBtnHtml = `<button id="favEpBtn" class="fav-btn ${faved ? 'on' : ''}">${faved ? '★ 已收藏' : '☆ 收藏'}</button>`;
    const skipHtml = `<button type="button" class="src-btn skip-btn" data-skip="15">+15秒</button>` +
      `<button type="button" class="src-btn skip-btn" data-skip="30">+30秒</button>`;
    let html = `<div class="ep-srcs">${srcBtns}${skipHtml}${favBtnHtml}</div>`;
    const eps = state.plays[state.actFrom].eps;
    html += `<h3>共 ${eps.length} 集</h3><div class="ep-list">` +
      eps.map((e, i) =>
        `<button class="${i === state.actEp ? 'on' : ''}" data-ep="${i}" title="${escapeHtml(e.name)}">${escapeHtml(e.name)}</button>`).join('') +
      `</div>`;
    box.innerHTML = html;
    box.querySelectorAll('.ep-srcs .src-btn:not(.skip-btn)').forEach((b) => {
      b.addEventListener('click', () => {
        state.actFrom = +b.dataset.from;
        state.actEp = -1;
        renderEpBlock(h);
      });
    });
    const favEpBtn = box.querySelector('#favEpBtn');
    if (favEpBtn) favEpBtn.addEventListener('click', toggleCurrentFavorite);
    box.querySelectorAll('.ep-srcs .skip-btn').forEach((b) => {
      b.addEventListener('click', () => skipBy(+b.dataset.skip));
    });
    box.querySelectorAll('.ep-list button').forEach((b) => {
      b.addEventListener('click', () => playEpisode(state.actFrom, +b.dataset.ep, 0, false));
    });
    updateEpNav();
  }

  // 收藏/取消收藏当前影片（含正在播放的线路与剧集地址）
  function toggleCurrentFavorite() {
    const v = state.detail;
    if (!v) return;
    const id = v.vod_id, src = state.src;
    if (isFavorited(id, src)) {
      removeFavorite(id, src);
    } else {
      const p = state.plays[state.actFrom];
      const ep = (p && state.actEp >= 0) ? p.eps[state.actEp] : null;
      addFavorite({
        id, src,
        name: v.vod_name, pic: v.vod_pic, remarks: v.vod_remarks,
        from: p ? p.from : '',
        actFrom: state.actFrom, epIndex: state.actEp,
        epName: ep ? ep.name : '', epUrl: ep ? ep.url : '',
      });
    }
    renderEpBlock(findHistory(id, src));
  }

  function currentEps() {
    const p = state.plays[state.actFrom];
    return p && p.eps ? p.eps : [];
  }

  function updateEpNav() {
    const prevBtn = $('#prevEpBtn');
    const nextBtn = $('#nextEpBtn');
    const label = $('#epNavLabel');
    if (!prevBtn || !nextBtn) return;
    const eps = currentEps();
    const i = state.actEp;
    const playing = i >= 0 && i < eps.length;
    prevBtn.disabled = !playing || i <= 0;
    nextBtn.disabled = !playing || i >= eps.length - 1;
    if (label) {
      label.textContent = playing
        ? (eps[i].name || ('第' + (i + 1) + '集'))
        : '选择剧集开始播放';
    }
  }

  function stepEpisode(delta) {
    const next = state.actEp + delta;
    const eps = currentEps();
    if (next < 0 || next >= eps.length) return;
    playEpisode(state.actFrom, next, 0, false);
  }

  async function playEpisode(fromIdx, epIdx, seek, forceSeek) {
    const p = state.plays[fromIdx];
    if (!p || !p.eps[epIdx]) return;
    state.actFrom = fromIdx;
    state.actEp = epIdx;
    renderEpBlock(findHistory(state.detail.vod_id, state.src));
    const ep = p.eps[epIdx];
    $('#playerTip').classList.remove('hide');
    $('#playerTip').textContent = '解析播放地址…';
    try {
      const r = await fetch('/api/resolve?u=' + encodeURIComponent(ep.url));
      if (!r.ok) throw new Error('bad');
      const rv = await r.json();
      addHistory({
        id: state.detail.vod_id, src: state.src,
        name: state.detail.vod_name, pic: state.detail.vod_pic,
        remarks: state.detail.vod_remarks,
        from: p.from, actFrom: fromIdx, epIndex: epIdx, epName: ep.name,
        epUrl: ep.url, time: 0, duration: 0,
      });
      loadVideo(rv.url, rv.type, seek);
    } catch (e) {
      $('#playerTip').textContent = '解析失败，请换一个线路或剧集';
    }
  }

  function loadVideo(url, type, seek) {
    destroyHls();
    applyBaseRate();
    resumePending = seek > 0 ? seek : 0;
    resumeTries = 0;
    const streamUrl = '/api/stream?u=' + encodeURIComponent(url);
    $('#playerTip').classList.remove('hide');
    $('#playerTip').textContent = '加载播放地址…';
    if (type === 'hls') {
      if (window.Hls && Hls.isSupported()) {
        hls = new Hls({
          enableWorker: true,
          maxBufferLength: 30,
          maxMaxBufferLength: 60,
          backBufferLength: 90,
          fragLoadingMaxRetry: 3,
          fragLoadingRetryDelay: 500,
          fragLoadingMaxRetryDelay: 2000,
          manifestLoadingMaxRetry: 4,
          levelLoadingMaxRetry: 4,
        });
        hls.loadSource(streamUrl);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          $('#playerTip').classList.add('hide');
          video.play().catch(() => {});
        });
        let netRetry = 0;
        hls.on(Hls.Events.ERROR, (e, data) => {
          if (data.fatal) {
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              // 致命网络错误快速重试，退避 300ms 起、最多 8 次，避免固定等 3 秒造成拖动卡顿
              const delay = Math.min(300 * Math.pow(2, netRetry), 3000);
              netRetry++;
              if (netRetry <= 8) setTimeout(() => { if (hls) hls.startLoad(); }, delay);
              else if (hls) { destroyHls(); $('#playerTip').textContent = '网络不稳定，请重试'; }
            } else if (hls) { destroyHls(); $('#playerTip').textContent = '播放出错，请重试'; }
          }
        });
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = streamUrl;
        video.addEventListener('loadedmetadata', () => { $('#playerTip').classList.add('hide'); video.play().catch(() => {}); }, { once: true });
      } else {
        $('#playerTip').textContent = '当前浏览器不支持 HLS 播放';
      }
    } else {
      video.src = streamUrl;
      video.addEventListener('loadedmetadata', () => { $('#playerTip').classList.add('hide'); video.play().catch(() => {}); }, { once: true });
    }
  }

  function destroyHls() {
    if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
  }

  // 恢复进度：metadata/canplay/playing 等阶段重试，避免流未就绪时 seek 被忽略
  function tryResumeSeek() {
    if (resumePending <= 0) return;
    if (video.readyState < 1) return;
    const d = video.duration;
    let target = resumePending;
    if (isFinite(d) && d > 0) target = Math.min(target, Math.max(0, d - 3));
    try { video.currentTime = target; } catch (e) { return; }
    if (Math.abs(video.currentTime - target) < 1.5 || ++resumeTries >= 8) resumePending = 0;
  }
  ['loadedmetadata', 'loadeddata', 'canplay', 'playing', 'timeupdate'].forEach((ev) =>
    video.addEventListener(ev, tryResumeSeek));

  // 记录播放历史进度（节流）
  video.addEventListener('timeupdate', () => {
    if (!state.detail || state.actEp < 0) return;
    const now = Date.now();
    if (now - lastSave < 5000) return;
    lastSave = now;
    updateHistoryProgress(state.detail.vod_id, state.src, state.actEp, video.currentTime, video.duration);
  });
  window.addEventListener('beforeunload', () => {
    if (state.detail && state.actEp >= 0 && video.currentTime > 0) {
      updateHistoryProgress(state.detail.vod_id, state.src, state.actEp, video.currentTime, video.duration);
    }
  });
  video.addEventListener('ended', () => {
    const eps = currentEps();
    if (state.actEp >= 0 && state.actEp < eps.length - 1) stepEpisode(1);
  });
  const prevEpBtn = $('#prevEpBtn');
  const nextEpBtn = $('#nextEpBtn');
  if (prevEpBtn) prevEpBtn.addEventListener('click', () => stepEpisode(-1));
  if (nextEpBtn) nextEpBtn.addEventListener('click', () => stepEpisode(1));

  // ---------- 历史视图 ----------
  function renderHistory() {
    const list = loadHistory();
    const g = $('#historyGrid');
    $('#historyEmpty').hidden = list.length > 0;
    g.innerHTML = list.map((h) => {
      const pct = h.duration ? Math.min(100, Math.round((h.time / h.duration) * 100)) : 0;
      return `<div class="card" data-i="${h.id}|${h.src}">
        <div class="poster"><img src="${posterUrl(h.pic)}" loading="lazy" onerror="this.remove()"></div>
        <div class="meta">
          <div class="name">${escapeHtml(h.name)}</div>
          <div class="sub">${escapeHtml(h.epName || '')}${h.time ? ' · ' + fmtTime(h.time) : ''}</div>
          <div class="progress"><i style="width:${pct}%"></i></div>
        </div>
      </div>`;
    }).join('');
    g.querySelectorAll('.card').forEach((el) => {
      el.addEventListener('click', () => {
        const [id, src] = el.dataset.i.split('|');
        state.src = src;
        $('#srcSel').value = src;
        localStorage.setItem(SRC_KEY, src);
        loadCats();
        const h = findHistory(id, src);
        openDetail(id, { play: true, from: h.actFrom || 0, epIndex: h.epIndex, seek: h.time });
      });
    });
  }

  // ---------- 收藏视图 ----------
  function renderFavorites() {
    const list = loadFavorites().sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    const g = $('#favGrid');
    $('#favEmpty').hidden = list.length > 0;
    g.innerHTML = list.map((f) => {
      const s = state.sources.find((x) => x.key === f.src);
      const srcName = (s && s.name) || f.src;
      return `<div class="card" data-i="${f.id}|${f.src}">
        <div class="poster"><span class="src-tag">${escapeHtml(srcName)}</span><img src="${posterUrl(f.pic)}" loading="lazy" onerror="this.remove()"></div>
        <button class="fav-del" data-del="${f.id}|${f.src}" title="取消收藏">✕</button>
        <div class="meta">
          <div class="name">${escapeHtml(f.name)}</div>
          <div class="sub">${escapeHtml(f.epName || '')}${f.remarks ? (f.epName ? ' · ' : '') + escapeHtml(f.remarks) : ''}</div>
        </div>
      </div>`;
    }).join('');
    g.querySelectorAll('.card').forEach((el) => {
      el.addEventListener('click', () => {
        const [id, src] = el.dataset.i.split('|');
        state.src = src;
        $('#srcSel').value = src;
        localStorage.setItem(SRC_KEY, src);
        loadCats();
        const f = loadFavorites().find((x) => x.id === id && x.src === src);
        openDetail(id, {
          play: true,
          from: f && f.actFrom >= 0 ? f.actFrom : 0,
          epIndex: f && f.epIndex >= 0 ? f.epIndex : 0,
        }, src);
      });
    });
    g.querySelectorAll('.fav-del').forEach((d) => {
      d.addEventListener('click', (e) => {
        e.stopPropagation();
        const [id, src] = d.dataset.del.split('|');
        removeFavorite(id, src);
        renderFavorites();
      });
    });
  }

  function fmtTime(s) {
    s = Math.floor(s || 0);
    const m = Math.floor(s / 60);
    const ss = s % 60;
    return m > 0 ? `${m}分${ss.toString().padStart(2, '0')}秒` : `${ss}秒`;
  }

  // ---------- 搜索记录 ----------
  const HIST_KEY_S = 'vb_search_hist' + MODE_SUFFIX;   // 普通区/高级区搜索记录分开
  function getSearchHist() {
    try { return JSON.parse(localStorage.getItem(HIST_KEY_S) || '[]'); } catch (e) { return []; }
  }
  function saveSearchHist(list) { localStorage.setItem(HIST_KEY_S, JSON.stringify(list)); }
  function addSearchHist(kw) {
    kw = (kw || '').trim();
    if (!kw) return;
    const list = getSearchHist().filter((x) => x.toLowerCase() !== kw.toLowerCase());
    list.unshift(kw);
    saveSearchHist(list.slice(0, 10));
  }
  function renderSearchHist() {
    const box = $('#searchHist');
    const list = getSearchHist();
    if (!list.length) { box.hidden = true; return; }
    box.innerHTML = list.map((k) =>
      `<li data-k="${escapeHtml(k)}"><span class="his-txt">${escapeHtml(k)}</span><span class="his-del" data-del="${escapeHtml(k)}">✕</span></li>`
    ).join('') + `<li class="his-clear">清空搜索记录</li>`;
    box.hidden = false;
    box.querySelectorAll('li[data-k]').forEach((li) => {
      li.addEventListener('click', (e) => {
        if (e.target.classList.contains('his-del')) return;
        const k = li.dataset.k;
        $('#kw').value = k;
        hideSearchHist();
        addSearchHist(k);
        state.kw = k; state.cat = '';
        renderCats();
        searchAll();
      });
    });
    box.querySelectorAll('.his-del').forEach((d) => {
      d.addEventListener('click', (e) => {
        e.stopPropagation();
        saveSearchHist(getSearchHist().filter((x) => x !== d.dataset.del));
        renderSearchHist();
      });
    });
    const clear = box.querySelector('.his-clear');
    if (clear) clear.addEventListener('click', () => { saveSearchHist([]); renderSearchHist(); });
  }
  function hideSearchHist() { $('#searchHist').hidden = true; }

  // ---------- 事件 ----------
  $('#searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    state.kw = $('#kw').value.trim();
    state.cat = '';
    renderCats();
    if (state.kw) { addSearchHist(state.kw); searchAll(); }
    else resetAndLoad();
  });
  $('#kw').addEventListener('focus', renderSearchHist);
  $('#kw').addEventListener('blur', () => setTimeout(hideSearchHist, 150));
  $('#moreBtn').addEventListener('click', () => fetchList(++state.page, true));
  $('#backBtn').addEventListener('click', () => {
    if (detailNav && history.length > 1) { try { history.back(); } catch (e) { detailNav = false; showView('home'); renderGrid(state.list); } }
    else { showView('home'); renderGrid(state.list); }
  });
  $('#brand').addEventListener('click', () => { showView('home'); renderGrid(state.list); });
  $('#homeBtn').addEventListener('click', () => { showView('home'); renderGrid(state.list); });
  $('#backHistoryBtn').addEventListener('click', () => { showView('home'); renderGrid(state.list); });
  $('#historyBtn').addEventListener('click', () => { renderHistory(); showView('history'); });
  $('#clearHistoryBtn').addEventListener('click', () => {
    if (confirm('确定清空全部播放历史吗？')) { saveHistoryList([]); renderHistory(); }
  });
  $('#favBtn').addEventListener('click', () => { renderFavorites(); showView('favorites'); });
  $('#backFavBtn').addEventListener('click', () => { showView('home'); renderGrid(state.list); });
  $('#clearFavBtn').addEventListener('click', () => {
    if (confirm('确定清空全部收藏吗？')) { saveFavorites([]); renderFavorites(); }
  });
  // ---------- 启动 ----------
  async function init() {
    const sel = $('#srcSel');
    sel.addEventListener('change', () => {
      state.src = sel.value;
      localStorage.setItem(SRC_KEY, state.src);
      state.cat = ''; state.kw = ''; $('#kw').value = '';
      loadCats();
      resetAndLoad();
    });
    await loadSources();
    loadCats();
    renderMore();
    fetchList(1, false);
  }
  init();

  // ---------- 云同步（历史/收藏/搜索记录存云端，支持多设备与清数据后恢复） ----------
  const SYNC_CODE_KEY = 'vb_sync_code';
  const SYNC_ON_KEY = 'vb_sync_on';
  const SYNC_MAX_H = 30;
  const SYNC_MAX_F = 100;
  const SYNC_MAX_S = 10;
  let syncPushTimer = null;
  let syncLastSnap = '';

  function syncCode() {
    const s = (localStorage.getItem(SYNC_CODE_KEY) || '').trim();
    if (s.length < 4 || s.length > 64) return '';
    return s;
  }
  function syncEnabled() { return localStorage.getItem(SYNC_ON_KEY) === '1' && !!syncCode(); }
  function syncMode() { return PRO_MODE ? 'pro' : 'normal'; }

  function syncSetStatus(msg, ok) {
    const el = document.getElementById('syncStatus');
    if (el) { el.textContent = msg || ''; el.style.color = ok === false ? '#e06666' : '#7cc36a'; }
  }

  const SYNC_MT_KEY = 'vb_sync_mt';
  let syncTimerId = null;
  function syncMt() { return Number(localStorage.getItem(SYNC_MT_KEY) || 0) || 0; }
  function syncApply(data, mt) {
    localStorage.setItem(HISTORY_KEY, JSON.stringify((Array.isArray(data.history) ? data.history : []).slice(0, SYNC_MAX_H)));
    localStorage.setItem(FAV_KEY, JSON.stringify((Array.isArray(data.favorites) ? data.favorites : []).slice(0, SYNC_MAX_F)));
    if (Array.isArray(data.searchHistory)) {
      const sh = data.searchHistory.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()).slice(0, SYNC_MAX_S);
      localStorage.setItem(HIST_KEY_S, JSON.stringify(sh));
    }
    localStorage.setItem(SYNC_MT_KEY, String(mt));
    try { renderHistory(); } catch (e) { }
    try { renderFavorites(); } catch (e) { }
    try { const sb = document.getElementById('searchHist'); if (sb && !sb.hidden) renderSearchHist(); } catch (e) { }
  }
  function syncStartTick() {
    if (syncTimerId) return;
    syncTimerId = setInterval(syncTick, 300000);
  }

  function syncSnap() {
    return JSON.stringify({
      h: loadHistory().map((x) => [x.id, x.src, x.epIndex]),
      f: loadFavorites().map((x) => [x.id, x.src]),
      s: getSearchHist(),
    });
  }

  function syncUrl(q) { return (typeof api === 'function') ? api(q) : q; }

  // 拉取云端记录
  async function syncFetchRemote() {
    const code = syncCode();
    if (!code) throw new Error('no-sync-code');
    const r = await fetch(syncUrl('/api/sync?key=' + encodeURIComponent(code) + '&mode=' + syncMode()));
    if (!r.ok) throw new Error('http ' + r.status);
    const j = await r.json();
    if (!j || !j.ok) throw new Error('bad response');
    return j.data || {};
  }

  function syncRemoteCount(d) {
    const h = Array.isArray(d.history) ? d.history.length : 0;
    const f = Array.isArray(d.favorites) ? d.favorites.length : 0;
    const s = Array.isArray(d.searchHistory) ? d.searchHistory.length : 0;
    return h + f + s;
  }

  // 自动同步：云端更新则恢复，本地更新才上传；本地为空时绝不上传，避免覆盖云端
  async function syncPull(silent) {
    if (!syncEnabled()) return false;
    try {
      const data = await syncFetchRemote();
      const remoteMt = Number(data.updatedAt) || 0;
      const remoteHas = syncRemoteCount(data) > 0;
      const localMt = syncMt();
      const localHas = loadHistory().length > 0 || loadFavorites().length > 0 || getSearchHist().length > 0;
      if (remoteHas && remoteMt > localMt) {
        syncApply(data, remoteMt);
        if (!Array.isArray(data.searchHistory) && getSearchHist().length) { await syncPush(true); }
        if (!silent) syncSetStatus('已从云端同步 ' + new Date().toLocaleTimeString(), true);
      } else if (localHas && (localMt > remoteMt || !remoteHas)) {
        await syncPush(false);
        if (!silent) syncSetStatus('已上传到云端 ' + new Date().toLocaleTimeString(), true);
      } else if (!silent) {
        syncSetStatus('已是最新 ' + new Date().toLocaleTimeString(), true);
      }
      syncLastSnap = syncSnap();
      return true;
    } catch (e) {
      if (!silent) syncSetStatus('同步失败：' + e.message, false);
      return false;
    }
  }

  // force=true 才允许本地为空时上传（仅用户明确点「保存到云端」）
  async function syncPush(force) {
    const code = syncCode();
    if (!syncEnabled() || !code) return false;
    const history = loadHistory();
    const favorites = loadFavorites();
    const searchHistory = getSearchHist();
    if (!force && !history.length && !favorites.length && !searchHistory.length) return false;
    try {
      const updatedAt = Date.now();
      const r = await fetch(syncUrl('/api/sync?key=' + encodeURIComponent(code) + '&mode=' + syncMode()), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ history: history, favorites: favorites, searchHistory: searchHistory, updatedAt: updatedAt }),
      });
      if (!r.ok) throw new Error('http ' + r.status);
      let serverMt = updatedAt;
      try {
        const j = await r.json();
        if (j && j.data && Number(j.data.updatedAt)) serverMt = Number(j.data.updatedAt);
      } catch (e) { }
      localStorage.setItem(SYNC_MT_KEY, String(serverMt));
      syncLastSnap = syncSnap();
      return true;
    } catch (e) {
      return false;
    }
  }

  function syncTick() {
    if (!syncEnabled()) return;
    const snap = syncSnap();
    if (snap === syncLastSnap) return;
    clearTimeout(syncPushTimer);
    syncPushTimer = setTimeout(function () { syncPush(false); }, 300000);
  }

  function syncOpenPanel() {
    const modal = document.getElementById('syncModal');
    const input = document.getElementById('syncCodeInput');
    if (input) input.value = syncCode();
    syncSetStatus(syncEnabled() ? '已开启，可选择「保存到云端」或「从云端恢复」' : '输入同步码（至少 4 位）后点保存或恢复', true);
    if (modal) modal.hidden = false;
  }

  function syncReadCode() {
    const input = document.getElementById('syncCodeInput');
    const code = (input ? input.value : '').trim();
    if (code.length < 4 || code.length > 64) { syncSetStatus('同步码至少 4 位', false); return ''; }
    localStorage.setItem(SYNC_CODE_KEY, code);
    localStorage.setItem(SYNC_ON_KEY, '1');
    return code;
  }

  // 保存：把本机记录上传到云端
  async function syncBackup() {
    if (!syncReadCode()) return;
    if (!loadHistory().length && !loadFavorites().length && !getSearchHist().length) {
      syncSetStatus('本机暂无记录，未上传', false);
      return;
    }
    syncSetStatus('正在检查云端…', true);
    try {
      const remote = await syncFetchRemote();
      const ln = loadHistory().length + loadFavorites().length + getSearchHist().length;
      const rn = syncRemoteCount(remote);
      if (rn > ln && !confirm('云端已有 ' + rn + ' 条记录，本机有 ' + ln + ' 条。\n继续保存会用本机记录覆盖云端，确定吗？')) {
        syncSetStatus('已取消保存', false);
        return;
      }
    } catch (e) { /* 云端不可达时仍允许保存 */ }
    syncSetStatus('正在保存到云端…', true);
    localStorage.setItem(SYNC_MT_KEY, String(Date.now()));
    const ok = await syncPush(true);
    if (ok) syncSetStatus('已保存到云端 ' + new Date().toLocaleTimeString(), true);
    else syncSetStatus('保存失败，请检查网络后重试', false);
    syncStartTick();
    const m = document.getElementById('syncModal');
    if (m && ok) m.hidden = true;
  }

  // 恢复：用云端记录覆盖本机（恢复上一次保存的记录）
  async function syncRestore() {
    if (!syncReadCode()) return;
    syncSetStatus('正在从云端恢复…', true);
    try {
      const data = await syncFetchRemote();
      if (syncRemoteCount(data) === 0) { syncSetStatus('云端暂无该同步码的记录', false); return; }
      syncApply(data, Number(data.updatedAt) || Date.now());
      syncLastSnap = syncSnap();
      syncSetStatus('已恢复云端记录 ' + new Date().toLocaleTimeString(), true);
      syncStartTick();
      const m = document.getElementById('syncModal');
      if (m) m.hidden = true;
    } catch (e) {
      syncSetStatus('恢复失败：' + e.message, false);
    }
  }

  // 事件委托：脚本可能早于弹窗插入 DOM 执行，直接绑定会绑不上
  document.addEventListener('click', function (ev) {
    const id = ev.target && ev.target.id;
    if (id === 'syncBtn') { syncOpenPanel(); return; }
    if (id === 'syncCloseBtn') { const m = document.getElementById('syncModal'); if (m) m.hidden = true; return; }
    if (id === 'syncBackupBtn') { syncBackup(); return; }
    if (id === 'syncRestoreBtn') { syncRestore(); return; }
    if (id === 'syncSaveBtn') { syncBackup(); return; }
    const m = document.getElementById('syncModal');
    if (m && !m.hidden && ev.target === m) { m.hidden = true; }
  });

  if (syncEnabled()) {
    syncPull(true);
    syncStartTick();
  }

})();
