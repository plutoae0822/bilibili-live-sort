/*!
 * bilibili-live-sort · content.js
 *
 * 目标区域：
 *   1. 动态页左侧「正在直播」栏目（t.bilibili.com，div 卡片）
 *   2. 正在关注页的九宫格直播间（link.bilibili.com，a / div 卡片）
 * 两个区域共用同一份顺序（默认开启），拖一次两处同步。
 *
 * 识别链路（从可靠到兜底）：
 *   A. 已知站点类名（动态页的 .bili-dyn-live-users__item*）
 *   B. 用户手动标记过的区域（记住选择器）
 *   C. 直播间链接的父级分组（关注页一般是 a 卡片）
 */
(function () {
  'use strict';
  if (window.__lpLiveSortBooted) return;
  window.__lpLiveSortBooted = true;

  const C = window.BPLiveSortCore;
  if (!C) {
    console.warn('[直播排序] core.js 没有加载成功，插件包可能不完整。');
    return;
  }

  const HOST = location.host;
  const CFG_KEY = 'lpLiveSort.config';
  const ORDER_PREFIX = 'lpLiveSort.order.';
  const LEARNED_KEY = 'lpLiveSort.learned';
  const NAMES_KEY = 'lpLiveSort.names';
  const FAVS_KEY = 'lpLiveSort.favs';
  const BLOCKED_KEY = 'lpLiveSort.blocked';
  const FOLLOW_API = 'https://api.live.bilibili.com/xlive/web-ucenter/user/following';
  const ORDER_LIMIT = 2000;
  const POS_KEY = 'lpLiveSort.panelPos:';
  const PANEL_ID = 'lp-ls-panel';
  const FAB_ID = 'lp-ls-fab';
  const OVERLAY_ID = 'lp-ls-overlay';
  const LIST_ID = 'lp-ls-list';
  const GRID_ID = 'lp-ls-grid';
  const GRID_PAGE_SIZE = 9;

  // 动态页「正在直播」栏目的真实类名（B 站线上结构）。
  const CARD_PROFILES = [
    { cls: 'bili-dyn-live-users__item-container', label: '正在直播' },
    { cls: 'bili-dyn-live-users__item', label: '正在直播' },
  ];

  const hasChromeStore = (() => {
    try { return typeof chrome !== 'undefined' && !!chrome.storage && !!chrome.storage.local; }
    catch (e) { return false; }
  })();

  // ---------------------------------------------------------------- 存储
  function storeGet(keys) {
    return new Promise((resolve) => {
      if (hasChromeStore) {
        try { chrome.storage.local.get(keys, (r) => resolve(r || {})); }
        catch (e) { resolve({}); }
        return;
      }
      const out = {};
      keys.forEach((k) => {
        try {
          const v = localStorage.getItem(k);
          if (v) out[k] = JSON.parse(v);
        } catch (e) { /* ignore */ }
      });
      resolve(out);
    });
  }

  function storeGetAll() {
    return new Promise((resolve) => {
      if (hasChromeStore) {
        try { chrome.storage.local.get(null, (r) => resolve(r || {})); }
        catch (e) { resolve({}); }
        return;
      }
      const out = {};
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (!k || k.indexOf('lpLiveSort.') !== 0) continue;
          out[k] = JSON.parse(localStorage.getItem(k) || 'null');
        }
      } catch (e) { /* ignore */ }
      resolve(out);
    });
  }

  function storeSet(obj) {
    return new Promise((resolve) => {
      if (hasChromeStore) {
        try { chrome.storage.local.set(obj, () => resolve()); }
        catch (e) { resolve(); }
        return;
      }
      Object.keys(obj).forEach((k) => {
        try { localStorage.setItem(k, JSON.stringify(obj[k])); } catch (e) { /* ignore */ }
      });
      resolve();
    });
  }

  // ----------------------------------------------------------------- 状态
  const cfg = { panelOpen: true, unknownFirst: false, share: true, takeover: false, takeoverChosen: false };
  let order = [];
  let learned = [];
  let lastLists = [];
  const names = {};          // 昵称 → 房间号，用于两页之间对身份
  let namesDirty = false;
  let namesTimer = 0;
  let mutating = false;
  let drag = null;
  let suppressClickUntil = 0;
  let pickMode = false;
  let hoverEl = null;
  let editMode = false;
  let selected = null;
  let pendingRun = false;
  let editingReady = false;
  let overlay = null;
  let badgeRaf = 0;
  let listWin = null;
  let listBody = null;
  let listCount = null;
  let listBlockedBtn = null;
  let listTip = null;
  let listSelectedKey = null;
  let listSignature = '';
  let listDrag = null;
  let listOpen = false;
  let gridNode = null;
  let gridBody = null;
  let gridCount = null;
  let gridFoot = null;
  let gridTarget = null;
  let gridPage = 1;
  let gridSig = '';
  const nativePagers = [];
  let favs = [];              // 从接口拉到/缓存的全量关注（含未开播）
  let favsTs = 0;
  let blocked = [];           // 永不显示：{ n, r }
  let showBlocked = false;
  let fetching = false;

  const ui = {};

  function pageId() {
    const path = location.pathname.replace(/\/+$/, '') || '/';
    let hash = String(location.hash || '').replace(/\?.*$/, '').replace(/\/\d+\/?$/, '');
    if (hash === '#') hash = '';
    return HOST + path + hash;
  }

  function orderKey() {
    return ORDER_PREFIX + (cfg.share ? 'shared' : pageId());
  }

  function isBoundary(node) {
    return node === document.body || node === document.documentElement;
  }

  function isPanelEvent(target) {
    return !!(target && target.closest && target.closest(`#${PANEL_ID}, #${FAB_ID}, #${OVERLAY_ID}, #${LIST_ID}, #${GRID_ID}`));
  }

  function listOpts(list) {
    return {
      requireRoom: list.requireRoom !== false,
      cardClass: list.cardClass || null,
      allowText: !!list.allowText,
    };
  }

  /**
   * 带"昵称→房间号"对照的身份。两个页面结构不同，有时一边只有昵称、另一边只有房间号，
   * 靠这张本地表把两边对上，顺序才能真正同步。
   */
  function identify(el, opts) {
    const id = C.identityOf(el, opts);
    if (id.n && !id.r && names[id.n]) id.r = names[id.n];
    return id;
  }

  function rememberName(id) {
    if (!id || !id.n || !id.r) return;
    if (names[id.n] === id.r) return;
    names[id.n] = id.r;
    namesDirty = true;
  }

  function flushNames() {
    if (!namesDirty) return;
    namesDirty = false;
    const obj = {};
    obj[NAMES_KEY] = names;
    storeSet(obj);
  }

  // ------------------------------------------------------------- 黑名单
  function isBlocked(id) {
    if (!id || (!id.n && !id.r)) return false;
    return blocked.some((b) => (b.n && id.n === b.n) || (b.r && id.r === b.r));
  }

  function persistBlocked() {
    const obj = {};
    obj[BLOCKED_KEY] = { list: blocked };
    storeSet(obj);
  }

  function blockId(id) {
    if (!id) return false;
    const n = id.n ? C.normalizeName(id.n) : null;
    const r = id.r ? String(id.r) : null;
    if ((!n && !r) || isBlocked({ n, r })) return false;
    blocked = blocked.concat([{ n, r }]);
    persistBlocked();
    run();
    renderList(true);
    return true;
  }

  function unblockId(id) {
    if (!id) return false;
    const n = id.n ? C.normalizeName(id.n) : null;
    const r = id.r ? String(id.r) : null;
    const before = blocked.length;
    blocked = blocked.filter((b) => !((n && b.n === n) || (r && b.r === r)));
    if (blocked.length === before) return false;
    persistBlocked();
    run();
    renderList(true);
    return true;
  }

  /** 页面上直接隐藏（同时记住原 display，恢复时还原）。 */
  function hideCard(kid) {
    if (!kid) return;
    if (kid.getAttribute('data-lp-display') === null) {
      kid.setAttribute('data-lp-display', kid.style.display || '');
    }
    kid.style.display = 'none';
    kid.classList.add('lp-ls-hidden');
  }

  function restoreCard(kid) {
    if (!kid) return;
    const orig = kid.getAttribute('data-lp-display');
    if (orig !== null) {
      kid.style.display = orig;
      kid.removeAttribute('data-lp-display');
    }
    kid.classList.remove('lp-ls-hidden');
  }

  // ---------------------------------------------------- 拉取全部关注列表
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function fetchJson(url) {
    return fetch(url, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    }).then((res) => res.json());
  }

  async function fetchAllFavs(opts) {
    const silent = !!(opts && opts.silent);
    if (fetching) return 0;
    fetching = true;
    const btn = silent ? null : ui.fetchBtn;
    if (btn) { btn.disabled = true; btn.textContent = '拉取中…'; }
    let failed = false;

    try {
      const seen = new Map();
      let page = 1;
      let totalPage = 1;
      let pageSize = 50;   // 官方文档上限是 10，先试大一点，服务端会返回真实 pageSize
      while (page <= totalPage && page <= 80) {
        if (btn) btn.textContent = `拉取中 ${page}/${Math.max(totalPage, 1)}`;
        let json = null;
        try {
          json = await fetchJson(`${FOLLOW_API}?page=${page}&page_size=${pageSize}&ignoreRecord=1&hit_ab=true&_=${Date.now()}`);
        } catch (e) {
          console.warn('[直播排序] 拉取关注列表失败：', e);
          failed = true;
          break;
        }
        if (!json || json.code !== 0 || !json.data) {
          failed = true;
          break;
        }
        totalPage = Number(json.data.totalPage) || 1;
        const realSize = Number(json.data.pageSize);
        if (realSize > 0) pageSize = realSize;
        (json.data.list || []).forEach((item) => {
          const room = item && item.roomid != null ? String(item.roomid) : '';
          if (!room) return;
          if (seen.has(room)) return;
          seen.set(room, {
            n: item.uname ? C.normalizeName(item.uname) : null,
            r: room,
            uid: item.uid != null ? String(item.uid) : null,
            live: Number(item.live_status) === 1,
            face: item.face || null,
            cover: item.room_cover || null,
          });
        });
        page += 1;
        if (page <= totalPage) await sleep(200);
      }

      if (seen.size) {
        favs = Array.from(seen.values()).slice(0, 1200);
        favsTs = Date.now();
        favs.forEach((f) => { if (f.n && f.r) names[f.n] = f.r; });
        const obj = {};
        obj[FAVS_KEY] = { ts: favsTs, list: favs };
        obj[NAMES_KEY] = names;
        storeSet(obj);
        namesDirty = false;
        run();
        renderList(true);
      }

      if (!silent && listTip) {
        listTip.textContent = seen.size
          ? `已拉取 ${seen.size} 个关注（含未开播），已并入列表。`
          : '没拉到数据：可能没登录，或接口有变动。';
      }
      if (!silent && failed && ui.tip) {
        ui.tip.textContent = '拉取失败：需要在已登录的直播中心页面（link.bilibili.com）点这个按钮；仍失败就看控制台报错。';
      }
      return seen.size;
    } finally {
      fetching = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = favs.length ? '重新拉取' : '拉取关注';
      }
    }
  }

  // ------------------------------------------------------------- 识别区域
  function groupByParent(nodes) {
    const map = new Map();
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const parent = node.parentElement;
      if (!parent) continue;
      if (!map.has(parent)) map.set(parent, []);
      map.get(parent).push(node);
    }
    return map;
  }

  function detectProfiles() {
    const out = [];
    for (const prof of CARD_PROFILES) {
      let nodes;
      try { nodes = document.getElementsByClassName(prof.cls); } catch (e) { continue; }
      if (!nodes || !nodes.length) continue;
      groupByParent(Array.prototype.slice.call(nodes)).forEach((kids, parent) => {
        if (kids.length < 2) return;
        if (parent.closest && parent.closest(`#${PANEL_ID}, #${OVERLAY_ID}`)) return;
        const valid = kids.filter((kid) => C.isIdentity(C.identityOf(kid, { allowText: true })));
        if (valid.length < 2) return;
        out.push({
          container: parent,
          kids: valid,
          label: prof.label,
          cardClass: prof.cls,
          requireRoom: false,
          allowText: true,
          source: 'profile',
        });
      });
      if (out.length) break;
    }
    return out;
  }

  function detectLearned() {
    const out = [];
    learned.forEach((region) => {
      if (!region || !region.sel) return;
      let nodes;
      try { nodes = document.querySelectorAll(region.sel); } catch (e) { return; }
      Array.prototype.forEach.call(nodes, (container) => {
        if (container.closest && container.closest(`#${PANEL_ID}, #${OVERLAY_ID}`)) return;
        const kids = C.cardKids(container, {
          requireRoom: false,
          cardClass: region.cardClass || null,
          allowText: true,
        });
        if (kids.length < 2) return;
        out.push({
          container,
          kids,
          label: region.label || '已标记区域',
          cardClass: region.cardClass || null,
          requireRoom: false,
          allowText: true,
          source: 'learned',
        });
      });
    });
    return out;
  }

  function detectAnchors() {
    const out = [];
    const seen = new Set();
    const cache = new Map();
    const anchors = document.querySelectorAll('a[href*="live.bilibili.com/"]');
    for (let i = 0; i < anchors.length; i++) {
      const anchor = anchors[i];
      if (isPanelEvent(anchor)) continue;
      const lv = C.levelFromAnchor(anchor, { stopAt: isBoundary, cache, requireRoom: true, allowText: true });
      if (!lv || seen.has(lv.container)) continue;
      seen.add(lv.container);
      out.push({
        container: lv.container,
        kids: lv.kids,
        label: '直播区域',
        cardClass: null,
        requireRoom: true,
        allowText: true,
        source: 'anchor',
      });
    }
    return out;
  }

  function detect() {
    const lists = detectLearned()
      .concat(detectProfiles())
      .concat(detectAnchors());

    // 同一容器只留一份；被别的列表包住的外层容器去掉，避免重复排序
    const unique = [];
    const seen = new Set();
    lists.forEach((l) => {
      if (seen.has(l.container)) return;
      seen.add(l.container);
      unique.push(l);
    });
    return unique.filter((l) => !unique.some((o) => o !== l && l.container.contains(o.container)));
  }

  // -------------------------------------------------------------- 应用顺序
  function tagCard(el) {
    if (!el.classList.contains('lp-ls-card')) el.classList.add('lp-ls-card');
    if (editMode && el.getAttribute('draggable') !== 'false') el.setAttribute('draggable', 'false');
  }

  function run() {
    if (!editingReady) return;
    if (document.readyState === 'loading') return;
    if (drag) return;

    let lists;
    try { lists = detect(); } catch (e) {
      console.warn('[直播排序] 识别区域出错：', e);
      return;
    }
    lastLists = lists;

    // 先把「谁在直播」刷新成页面当前状态，再算顺序/渲染
    refreshLiveStatus();

    // 关注页优先走「原生数据级排序」：不动 DOM，只重排组件里的数组，B 站自己重新渲染
    const nativeApplied = (HOST === 'link.bilibili.com' && !cfg.takeover && syncNative());

    mutating = true;
    try {
      if (nativeApplied) {
        lists.forEach((list) => {
          list.kids.forEach((kid) => {
            rememberName(C.identityOf(kid, list.allowText ? { allowText: true } : undefined));
          });
        });
      } else {
        const liveCards = new Set();
        lists.forEach((list) => {
          const visible = [];
          list.kids.forEach((kid) => {
            const id = identify(kid, list.allowText ? { allowText: true } : undefined);
            rememberName(C.identityOf(kid, list.allowText ? { allowText: true } : undefined));
            if (isBlocked(id)) { hideCard(kid); return; }
            restoreCard(kid);
            visible.push(kid);
            liveCards.add(kid);
            tagCard(kid);
          });
          list.kids = visible;
          if (!order.length || visible.length < 2) return;
          C.applyOrder(list.container, visible, order, {
            unknownFirst: !!cfg.unknownFirst,
            allowText: !!list.allowText,
            identityOf: identify,
          });
        });
        document.querySelectorAll('.lp-ls-card').forEach((el) => {
          if (!liveCards.has(el)) el.classList.remove('lp-ls-card');
        });
      }
    } catch (e) {
      console.warn('[直播排序] 应用顺序出错：', e);
    } finally {
      setTimeout(() => { mutating = false; }, 0);
    }

    if (selected && selected.kid.isConnected === false) { selected = null; }
    if (namesDirty && !namesTimer) {
      namesTimer = setTimeout(() => { namesTimer = 0; flushNames(); }, 600);
    }
    updatePanel();
    refreshBadges();
    renderList(false);
    syncTakeover();
  }

  function scheduleRun() {
    if (pendingRun) return;
    pendingRun = true;
    requestAnimationFrame(() => { pendingRun = false; run(); });
  }

  // ---------------------------------------------------------------- 序号徽标
  function ensureOverlay() {
    if (overlay && overlay.parentNode) return overlay;
    overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.className = 'lp-ls-overlay';
    overlay.hidden = true;
    (document.documentElement || document.body).appendChild(overlay);
    return overlay;
  }

  function refreshBadges() {
    const ov = ensureOverlay();
    if (!editMode) {
      ov.hidden = true;
      ov.textContent = '';
      return;
    }
    ov.hidden = false;
    ov.textContent = '';

    const frag = document.createDocumentFragment();
    lastLists.forEach((list) => {
      list.kids.forEach((kid, i) => {
        const rect = kid.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const badge = document.createElement('div');
        badge.className = 'lp-ls-badge';
        badge.textContent = String(i + 1);
        badge.style.left = `${Math.round(rect.left + 3)}px`;
        badge.style.top = `${Math.round(rect.top + 3)}px`;
        frag.appendChild(badge);
      });
    });
    ov.appendChild(frag);
  }

  function scheduleBadges() {
    if (badgeRaf) return;
    badgeRaf = requestAnimationFrame(() => { badgeRaf = 0; refreshBadges(); });
  }

  // ------------------------------------------------------ 全部直播间列表
  /** 汇总：页面组件数据（最新最全）+ 拉取缓存 + 页面卡片 + 已保存顺序，按昵称/房间号合并。 */
  function listEntries() {
    const raw = [];

    // 1) 页面 Vue 里的关注数组：B 站自己维护，含全部关注 + 实时 live_status
    const store = ensureNativeData();
    if (store) {
      store.arr.forEach((it) => {
        const id = nativeItemId(it);
        if (!C.isIdentity(id) || isBlocked(id)) return;
        raw.push({ id, live: resolveLive(id, Number(it.live_status) === 1) });
      });
    }

    // 2) 「拉取关注」的缓存：主要补封面/头像，以及组件里没有的条目
    favs.forEach((f) => {
      const id = { n: f.n, r: f.r };
      if (isBlocked(id)) return;
      raw.push({
        id,
        live: resolveLive(id, f.live),
        face: f.face,
        cover: f.cover,
      });
    });

    lastLists.forEach((list) => {
      list.kids.forEach((kid) => {
        const id = identify(kid, list.allowText ? { allowText: true } : undefined);
        if (!C.isIdentity(id) || isBlocked(id)) return;
        raw.push({ id, onPage: true, live: resolveLive(id, false) });
      });
    });

    order.forEach((entry) => {
      const id = { n: entry.n, r: entry.r };
      if (isBlocked(id)) return;
      raw.push({ id, live: resolveLive(id, false) });
    });

    const merged = C.dedupeIds(raw);

    const rankByName = new Map();
    const rankByRoom = new Map();
    order.forEach((entry, i) => {
      if (entry.n && !rankByName.has(entry.n)) rankByName.set(entry.n, i);
      if (entry.r && !rankByRoom.has(entry.r)) rankByRoom.set(entry.r, i);
    });

    merged.forEach((entry, i) => {
      const ranks = [];
      if (entry.n && rankByName.has(entry.n)) ranks.push(rankByName.get(entry.n));
      if (entry.r && rankByRoom.has(entry.r)) ranks.push(rankByRoom.get(entry.r));
      entry.rank = ranks.length ? Math.min.apply(null, ranks) : 1e9;
      entry.seq = i;
      entry.key = C.idKey(entry);
    });

    // 排序记录里没有的（新出现的）主播：按「新卡片排到最前」决定放已知之前还是之后
    const knownFirst = (a, b) => {
      const aKnown = a.rank < 1e9;
      const bKnown = b.rank < 1e9;
      if (aKnown === bKnown) return 0;
      if (cfg.unknownFirst) return aKnown ? 1 : -1;
      return aKnown ? -1 : 1;
    };

    return merged.sort((a, b) => {
      const known = knownFirst(a, b);
      if (known) return known;
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.live !== b.live) return a.live ? -1 : 1;
      return a.seq - b.seq;
    });
  }

  function blockedEntries() {
    return C.dedupeIds(blocked.map((b) => ({ id: { n: b.n, r: b.r } })))
      .map((e) => ({ key: C.idKey(e), n: e.n, r: e.r, live: false }));
  }

  function buildListWindow() {
    if (listWin) return listWin;
    const win = document.createElement('div');
    win.id = LIST_ID;
    win.className = 'lp-ls-list';
    win.hidden = true;
    win.innerHTML = [
      '<div class="lp-ls-list-head" id="lp-ls-list-head">',
      '  <span class="lp-ls-list-title">全部直播间</span>',
      '  <span class="lp-ls-list-count" id="lp-ls-list-count"></span>',
      '  <button type="button" class="lp-ls-min" id="lp-ls-list-close" title="关闭">×</button>',
      '</div>',
      '<div class="lp-ls-list-body" id="lp-ls-list-body"></div>',
      '<div class="lp-ls-list-foot">',
      '  <div class="lp-ls-list-actions">',
      '    <button type="button" class="lp-ls-btn" id="lp-ls-blocked-toggle" hidden>已隐藏 0</button>',
      '  </div>',
      '  <div class="lp-ls-list-tip" id="lp-ls-list-tip">拖动一行调整顺序；点 ✕ 可永不显示；点一行定位到页面卡片。</div>',
      '</div>',
    ].join('');
    (document.documentElement || document.body).appendChild(win);

    listWin = win;
    listBody = win.querySelector('#lp-ls-list-body');
    listCount = win.querySelector('#lp-ls-list-count');
    listBlockedBtn = win.querySelector('#lp-ls-blocked-toggle');
    listTip = win.querySelector('#lp-ls-list-tip');
    const closeBtn = win.querySelector('#lp-ls-list-close');
    if (closeBtn) closeBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleList(false); });
    if (listBlockedBtn) {
      listBlockedBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        showBlocked = !showBlocked;
        renderList(true);
      });
    }

    // 行点击：选中 + 定位到页面卡片（已隐藏的行不参与）
    listBody.addEventListener('click', (e) => {
      const row = e.target.closest && e.target.closest('.lp-ls-row');
      if (!row || row.classList.contains('lp-ls-row-blocked')) return;
      const key = row.getAttribute('data-key');
      listSelectedKey = key;
      Array.from(listBody.children).forEach((r) => {
        r.classList.toggle('lp-ls-row-selected', r === row);
      });
      locateCard(key);
    });

    // 行拖动（已隐藏的行不参与）
    listBody.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const row = e.target.closest && e.target.closest('.lp-ls-row');
      if (!row || row.classList.contains('lp-ls-row-blocked')) return;
      listDrag = { row, startY: e.clientY, moved: false };
      e.preventDefault();
    });

    // 窗口可拖动
    const head = win.querySelector('#lp-ls-list-head');
    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest && e.target.closest('button')) return;
      const rect = win.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const ox = rect.left;
      const oy = rect.top;
      win.classList.add('lp-ls-moving');
      const onMove = (ev) => {
        if (Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) < 4) return;
        win.style.left = `${Math.max(0, ox + ev.clientX - startX)}px`;
        win.style.top = `${Math.max(0, oy + ev.clientY - startY)}px`;
        win.style.right = 'auto';
        win.style.bottom = 'auto';
      };
      const onUp = () => {
        win.classList.remove('lp-ls-moving');
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
      };
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onUp, true);
      e.preventDefault();
    });

    return win;
  }

  function makeRow(entry, label, isHiddenRow) {
    const row = document.createElement('div');
    row.className = 'lp-ls-row' + (isHiddenRow ? ' lp-ls-row-blocked' : '');
    row.setAttribute('data-key', entry.key);

    const idx = document.createElement('span');
    idx.className = 'lp-ls-row-idx';
    idx.textContent = String(label);

    const name = document.createElement('span');
    name.className = 'lp-ls-row-name';
    name.textContent = entry.n || `房间 ${entry.r}`;

    const meta = document.createElement('span');
    meta.className = 'lp-ls-row-meta';
    if (isHiddenRow) meta.textContent = '';
    else if (entry.live) meta.textContent = '直播中';
    else if (entry.r) meta.textContent = `房号 ${entry.r}`;

    const act = document.createElement('button');
    act.type = 'button';
    act.className = 'lp-ls-row-act';
    act.textContent = isHiddenRow ? '恢复' : '✕';
    act.title = isHiddenRow ? '恢复显示' : '永不显示这个直播间';
    act.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = { n: entry.n, r: entry.r };
      if (isHiddenRow) unblockId(id);
      else blockId(id);
    });

    row.appendChild(idx);
    row.appendChild(name);
    row.appendChild(meta);

    if (!isHiddenRow && !entry.onPage) {
      const tag = document.createElement('span');
      tag.className = 'lp-ls-row-tag';
      tag.textContent = '不在当前页';
      row.appendChild(tag);
    }
    if (isHiddenRow) {
      const tag = document.createElement('span');
      tag.className = 'lp-ls-row-tag lp-ls-row-tag-blocked';
      tag.textContent = '已隐藏';
      row.appendChild(tag);
    }

    row.appendChild(act);
    if (!isHiddenRow && entry.key === listSelectedKey) row.classList.add('lp-ls-row-selected');
    if (!isHiddenRow && entry.live) row.classList.add('lp-ls-row-live');
    return row;
  }

  function renderList(force) {
    if (!listWin || listWin.hidden) return;
    if (listDrag) return;

    const entries = listEntries();
    const hidden = blockedEntries();
    const sig = `${entries.map((e) => `${e.key}${e.live ? '1' : '0'}`).join('|')}#${showBlocked ? hidden.map((e) => e.key).join(',') : ''}`;

    setText(listCount, hidden.length ? `${entries.length} 个 · 隐藏 ${hidden.length}` : `${entries.length} 个`);
    if (listBlockedBtn) {
      listBlockedBtn.textContent = showBlocked ? '收起已隐藏' : `已隐藏 ${hidden.length}`;
      listBlockedBtn.hidden = !hidden.length && !showBlocked;
    }
    if (!force && sig === listSignature) return;
    listSignature = sig;

    listBody.textContent = '';
    const frag = document.createDocumentFragment();
    entries.forEach((entry, i) => frag.appendChild(makeRow(entry, i + 1, false)));
    if (showBlocked) {
      hidden.forEach((entry) => frag.appendChild(makeRow(entry, '—', true)));
    }
    listBody.appendChild(frag);
  }

  function toggleList(on) {
    buildListWindow();
    const open = on === undefined ? listWin.hidden : !!on;
    listOpen = open;
    listWin.hidden = !open;
    if (ui.listOpen) ui.listOpen.textContent = open ? '收起列表' : '排序列表';
    if (!open) {
      listSelectedKey = null;
      listDrag = null;
      return false;
    }
    renderList(true);
    return true;
  }

  function commitListOrder(keys) {
    const byKey = new Map(listEntries().map((e) => [e.key, e]));
    const next = [];
    keys.forEach((key) => {
      const entry = byKey.get(key);
      if (entry) next.push({ n: entry.n || null, r: entry.r || null });
    });
    if (next.length < 2) return;
    order = C.mergeOrder(next, order, 1000);
    const obj = {};
    obj[orderKey()] = order;
    storeSet(obj);
    updatePanel();
    run();
    renderList(true);
  }

  function commitListOrderFromDom() {
    const keys = Array.from(listBody.children)
      .filter((row) => !row.classList.contains('lp-ls-row-blocked'))
      .map((row) => row.getAttribute('data-key'))
      .filter(Boolean);
    commitListOrder(keys);
  }

  function moveListRow(delta) {
    if (!listSelectedKey || !listBody) return false;
    const rows = Array.from(listBody.children).filter((r) => !r.classList.contains('lp-ls-row-blocked'));
    const from = rows.findIndex((r) => r.getAttribute('data-key') === listSelectedKey);
    if (from < 0) return false;
    const to = Math.max(0, Math.min(rows.length - 1, from + delta));
    if (to === from) return false;
    const row = rows[from];
    const ref = delta > 0 ? rows[to].nextSibling : rows[to];
    listBody.insertBefore(row, ref || null);
    Array.from(listBody.children)
      .filter((r) => !r.classList.contains('lp-ls-row-blocked'))
      .forEach((r, i) => {
        const idx = r.querySelector('.lp-ls-row-idx');
        if (idx) idx.textContent = String(i + 1);
      });
    commitListOrderFromDom();
    return true;
  }

  function locateCard(key) {
    for (const list of lastLists) {
      for (const kid of list.kids) {
        const id = identify(kid, list.allowText ? { allowText: true } : undefined);
        if (C.idKey(id) !== key) continue;
        if (typeof kid.scrollIntoView === 'function') {
          try { kid.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
          catch (e) { kid.scrollIntoView(); }
        }
        kid.classList.add('lp-ls-flash');
        setTimeout(() => kid.classList.remove('lp-ls-flash'), 900);
        return true;
      }
    }
    return false;
  }

  // ------------------------------------------------- 接管九宫格（跨页排序）
  function pickTakeoverContainer() {
    if (HOST !== 'link.bilibili.com') return null;
    if (!lastLists.length) return null;
    const preferred = lastLists.find((l) => l.source === 'learned')
      || lastLists.find((l) => l.source === 'anchor')
      || lastLists[0];
    if (!preferred) return null;
    const container = preferred.container;
    if (!container || !container.parentElement) return null;
    if (container.closest && container.closest(`#${GRID_ID}`)) return null;
    return container;
  }

  function ensureGridNode(target) {
    if (gridNode && gridNode.parentNode && gridTarget === target) {
      if (gridNode.previousSibling !== target) {
        target.parentElement.insertBefore(gridNode, target.nextSibling);
      }
      return gridNode;
    }

    teardownGrid();

    const node = document.createElement('div');
    node.id = GRID_ID;
    node.className = 'lp-ls-grid';
    node.innerHTML = [
      '<div class="lp-ls-grid-head">',
      '  <span class="lp-ls-grid-count" id="lp-ls-grid-count"></span>',
      '</div>',
      '<div class="lp-ls-grid-body" id="lp-ls-grid-body"></div>',
      '<div class="lp-ls-grid-foot" id="lp-ls-grid-foot"></div>',
    ].join('');

    gridNode = node;
    gridBody = node.querySelector('#lp-ls-grid-body');
    gridCount = node.querySelector('#lp-ls-grid-count');
    gridFoot = node.querySelector('#lp-ls-grid-foot');

    target.parentElement.insertBefore(node, target.nextSibling);
    gridTarget = target;
    if (target.getAttribute('data-lp-display') === null) {
      target.setAttribute('data-lp-display', target.style.display || '');
    }
    target.style.display = 'none';
    hideNativePager(target);
    return node;
  }

  /** 把 B 站自己的分页条也藏掉，避免页面上出现两套分页。 */
  function hideNativePager(target) {
    const parent = target.parentElement;
    if (!parent) return;
    Array.from(parent.children).forEach((el) => {
      if (!el || el === target || el === gridNode) return;
      if (el.getAttribute && el.getAttribute('data-lp-pager') === '1') return;
      const text = (el.textContent || '').replace(/\s+/g, '');
      if (text.length > 300) return;
      if (!text.includes('下一页') && !text.includes('跳至')) return;
      if (el.getAttribute('data-lp-display') === null) {
        el.setAttribute('data-lp-display', el.style.display || '');
      }
      el.setAttribute('data-lp-pager', '1');
      el.style.display = 'none';
      nativePagers.push(el);
    });
  }

  function teardownGrid() {
    if (gridNode && gridNode.parentNode) gridNode.parentNode.removeChild(gridNode);
    gridNode = null;
    gridBody = null;
    gridCount = null;
    gridFoot = null;
    gridSig = '';
    if (gridTarget) {
      restoreCard(gridTarget);
      gridTarget = null;
    }
    while (nativePagers.length) {
      const el = nativePagers.pop();
      if (el && el.getAttribute) el.removeAttribute('data-lp-pager');
      restoreCard(el);
    }
  }

  function makeGridCard(entry) {
    const card = document.createElement('div');
    card.className = 'lp-ls-gcard';
    if (entry.live) card.classList.add('lp-ls-gcard-live');

    const cover = document.createElement('span');
    cover.className = 'lp-ls-gcover';
    const img = entry.cover || entry.face;
    if (img) cover.style.backgroundImage = `url("${String(img).replace(/^http:/, 'https:')}")`;
    card.appendChild(cover);

    const badge = document.createElement('span');
    badge.className = entry.live ? 'lp-ls-glive' : 'lp-ls-gstate';
    badge.textContent = entry.live ? '直播中' : '未开播';
    card.appendChild(badge);

    const name = document.createElement('span');
    name.className = 'lp-ls-gname';
    if (entry.face) {
      const avatar = document.createElement('span');
      avatar.className = 'lp-ls-gavatar';
      avatar.style.backgroundImage = `url("${String(entry.face).replace(/^http:/, 'https:')}")`;
      name.appendChild(avatar);
    }
    const text = document.createElement('span');
    text.className = 'lp-ls-gname-text';
    text.textContent = entry.n || `房间 ${entry.r}`;
    name.appendChild(text);
    card.appendChild(name);

    if (entry.r) {
      const link = document.createElement('a');
      link.className = 'lp-ls-glink';
      link.href = `https://live.bilibili.com/${entry.r}`;
      link.target = '_blank';
      link.rel = 'noreferrer';
      card.appendChild(link);
    }

    const hide = document.createElement('button');
    hide.type = 'button';
    hide.className = 'lp-ls-gblock';
    hide.title = '永不显示这个直播间';
    hide.textContent = '✕';
    hide.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      blockId({ n: entry.n, r: entry.r });
    });
    card.appendChild(hide);
    return card;
  }

  /** 底部数字分页，样式对齐 B 站原生（1 2 3 … 42 下一页 跳至 [] 页）。 */
  function renderPager(pages) {
    if (!gridFoot) return;
    gridFoot.textContent = '';

    const addBtn = (label, target, opts) => {
      const o = opts || {};
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lp-ls-page-btn' + (o.active ? ' is-active' : '');
      btn.textContent = label;
      if (o.disabled) btn.disabled = true;
      else btn.addEventListener('click', (e) => { e.stopPropagation(); setGridPage(target); });
      gridFoot.appendChild(btn);
    };
    const addGap = () => {
      const gap = document.createElement('span');
      gap.className = 'lp-ls-page-gap';
      gap.textContent = '…';
      gridFoot.appendChild(gap);
    };

    addBtn('上一页', gridPage - 1, { disabled: gridPage <= 1 });

    if (pages <= 7) {
      for (let p = 1; p <= pages; p++) addBtn(String(p), p, { active: p === gridPage });
    } else {
      addBtn('1', 1, { active: gridPage === 1 });
      if (gridPage > 3) addGap();
      const start = Math.max(2, gridPage - 1);
      const end = Math.min(pages - 1, gridPage + 1);
      for (let p = start; p <= end; p++) addBtn(String(p), p, { active: p === gridPage });
      if (gridPage < pages - 2) addGap();
      addBtn(String(pages), pages, { active: gridPage === pages });
    }

    addBtn('下一页', gridPage + 1, { disabled: gridPage >= pages });

    const jump = document.createElement('span');
    jump.className = 'lp-ls-page-jumpwrap';
    const label = document.createElement('span');
    label.textContent = '跳至';
    const input = document.createElement('input');
    input.type = 'text';
    input.inputMode = 'numeric';
    input.className = 'lp-ls-page-jump';
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.stopPropagation();
      const n = parseInt(input.value, 10);
      if (Number.isFinite(n)) setGridPage(n);
    });
    const unit = document.createElement('span');
    unit.textContent = '页';
    jump.appendChild(label);
    jump.appendChild(input);
    jump.appendChild(unit);
    gridFoot.appendChild(jump);
  }

  function setGridPage(page) {
    gridPage = page;
    renderTakeover(true);
    if (gridNode && typeof gridNode.scrollIntoView === 'function') {
      try { gridNode.scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (e) { /* ignore */ }
    }
  }

  function renderTakeover(force) {
    if (!gridBody) return;
    const entries = listEntries();
    if (!entries.length) {
      teardownGrid();
      return;
    }

    // 和原页面一致：直播中排前面、未开播排后面，一条九宫格铺满 9 格
    const ordered = entries.slice().sort((a, b) => (a.live === b.live ? 0 : (a.live ? -1 : 1)));
    const pages = Math.max(1, Math.ceil(ordered.length / GRID_PAGE_SIZE));
    gridPage = Math.min(Math.max(1, gridPage), pages);

    const start = (gridPage - 1) * GRID_PAGE_SIZE;
    const slice = ordered.slice(start, start + GRID_PAGE_SIZE);
    const sig = `${gridPage}|${pages}|${ordered.length}|${blocked.length}|${slice.map((e) => `${e.key}${e.live ? '1' : '0'}`).join('|')}`;
    if (!force && sig === gridSig) return;
    gridSig = sig;

    setText(gridCount, `共 ${ordered.length} 个${blocked.length ? ` · 已隐藏 ${blocked.length}` : ''}`);

    gridBody.textContent = '';
    const frag = document.createDocumentFragment();
    slice.forEach((entry) => frag.appendChild(makeGridCard(entry)));
    gridBody.appendChild(frag);

    renderPager(pages);
  }

  function syncTakeover() {
    const target = pickTakeoverContainer();
    if (HOST !== 'link.bilibili.com' || !cfg.takeover || !target) {
      teardownGrid();
      return;
    }
    ensureGridNode(target);
    renderTakeover();
  }

  // ------------------------------------------------- 原生模式（Vue 数据级排序）
  // 「我的关注」是 Vue 2 应用：卡片和分页都由组件里的关注数组渲染。
  // 直接把那个数组按我们的顺序重排，B 站会自己重新渲染 —— 卡片、分页、计数全部是原生 UI。
  let nativeStore = null;     // { vm, key, arr }
  let nativeRemoved = [];     // 因「永不显示」被从数组里摘掉的条目
  let nativeSig = '';
  let nativeArrRef = null;
  let nativeMissAt = 0;
  let nativeActive = false;
  let liveStatus = { byRoom: new Map(), byName: new Map() };
  let apiLive = { byRoom: new Map(), byName: new Map(), at: 0 };
  let statusPollAt = 0;
  let statusPollBusy = false;
  let statusWarned = false;
  let autoRefetchAt = 0;

  function looksLikeFollowItem(it) {
    if (!it || typeof it !== 'object') return false;
    const room = it.roomid != null ? it.roomid : (it.room_id != null ? it.room_id : it.roomId);
    const name = it.uname || it.uname_ || it.nickname || it.user_name;
    if (room == null || !name) return false;
    return typeof room === 'number' || /^\d+$/.test(String(room));
  }

  function isFollowArray(arr) {
    if (!Array.isArray(arr) || arr.length < 2 || arr.length > 3000) return false;
    let ok = 0;
    for (let i = 0; i < arr.length; i++) if (looksLikeFollowItem(arr[i])) ok += 1;
    return ok / arr.length >= 0.9;
  }

  /** 从一个普通对象里（有限深度）收集数组，用于找 Vuex/嵌套 state。 */
  function collectArrays(obj, depth, out, seen) {
    if (!obj || typeof obj !== 'object' || depth < 0) return;
    if (seen.has(obj)) return;
    seen.add(obj);
    if (Array.isArray(obj)) {
      out.push(obj);
      return;
    }
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const val = obj[keys[i]];
      if (val && typeof val === 'object') collectArrays(val, depth - 1, out, seen);
    }
  }

  function searchVm(root) {
    const seenVm = new Set();
    const queue = [root];
    let guard = 0;
    while (queue.length && guard++ < 5000) {
      const vm = queue.shift();
      if (!vm || seenVm.has(vm)) continue;
      seenVm.add(vm);

      const arrays = [];
      const seenObj = new Set();
      collectArrays(vm.$data, 3, arrays, seenObj);
      // 关注列表通常在 Vuex 里：state.follow.list / state.userFollow.list ...
      if (vm.$store && vm.$store.state) collectArrays(vm.$store.state, 4, arrays, seenObj);

      for (let i = 0; i < arrays.length; i++) {
        if (isFollowArray(arrays[i])) return { vm, arr: arrays[i] };
      }

      const kids = vm.$children || [];
      for (let i = 0; i < kids.length; i++) queue.push(kids[i]);
    }
    return null;
  }

  function findVueArray() {
    const roots = [];
    const stack = [document.body];
    let guard = 0;
    while (stack.length && guard++ < 5000) {
      const node = stack.pop();
      if (!node) continue;
      if (node.__vue__) roots.push(node.__vue__);
      const kids = node.children || [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    for (let i = 0; i < roots.length; i++) {
      const found = searchVm(roots[i]);
      if (found) return found;
    }
    return null;
  }

  function nativeItemId(it) {
    if (!it) return { n: null, r: null };
    const rawName = it.uname || it.uname_ || it.nickname || it.user_name || null;
    const n = rawName ? C.normalizeName(rawName) : null;
    const rawRoom = it.roomid != null ? it.roomid
      : (it.room_id != null ? it.room_id : it.roomId);
    const r = rawRoom != null ? String(rawRoom) : null;
    return { n, r };
  }

  function nativeLive(it) {
    if (!it) return false;
    const raw = it.live_status != null ? it.live_status : it.liveStatus;
    return Number(raw) === 1 || raw === true;
  }

  /** 拿到（并缓存）页面 Vue 里的关注数组；找不到时返回 null。 */
  function ensureNativeData() {
    if (HOST !== 'link.bilibili.com') {
      nativeStore = null;
      return null;
    }
    const now = Date.now();
    if (nativeStore && now - nativeStore.at < 10000) return nativeStore;
    if (!nativeStore && now - nativeMissAt < 5000) return null;
    nativeStore = findVueArray();
    if (nativeStore) nativeStore.at = now;
    else nativeMissAt = now;
    return nativeStore;
  }

  function cardLooksLive(kid) {
    const txt = String((kid && kid.textContent) || '');
    if (txt.includes('直播中')) return true;
    if (txt.includes('未开播')) return false;
    return null;
  }

  /**
   * 实时直播状态：以页面自己的数据为准（B 站会轮询更新组件数据 / 卡片状态），
   * 而不是「拉取关注」时的快照 —— 否则下播了还显示直播中、开播了还显示未开播。
   */
  function refreshLiveStatus() {
    const byRoom = new Map();
    const byName = new Map();

    const store = ensureNativeData();
    if (store) {
      store.arr.forEach((it) => {
        const id = nativeItemId(it);
        const live = nativeLive(it);
        if (id.r) byRoom.set(id.r, live);
        if (id.n) byName.set(id.n, live);
      });
    }

    // 页面数据缺失时，用接口轮询到的状态补上
    apiLive.byRoom.forEach((v, k) => { if (!byRoom.has(k)) byRoom.set(k, v); });
    apiLive.byName.forEach((v, k) => { if (!byName.has(k)) byName.set(k, v); });

    lastLists.forEach((list) => {
      list.kids.forEach((kid) => {
        const live = cardLooksLive(kid);
        if (live === null) return;
        const id = identify(kid, list.allowText ? { allowText: true } : undefined);
        if (id.r && !byRoom.has(id.r)) byRoom.set(id.r, live);
        if (id.n && !byName.has(id.n)) byName.set(id.n, live);
      });
    });

    liveStatus = { byRoom, byName };
  }

  function resolveLive(id, fallback) {
    if (!id) return !!fallback;
    if (id.r && liveStatus.byRoom.has(id.r)) return liveStatus.byRoom.get(id.r);
    if (id.n && liveStatus.byName.has(id.n)) return liveStatus.byName.get(id.n);
    return !!fallback;
  }

  // -------------------------------------------------- 状态自动轮询（兜底）
  // 读不到页面组件数据时，用 B 站「关注且正在直播」的轻量接口自查，
  // 避免每换一次状态都要手动点「重新拉取」。
  const LIVE_LIST_API = 'https://api.live.bilibili.com/xlive/web-ucenter/v1/xfetter/GetWebList';

  function pickRooms(data) {
    if (!data) return [];
    if (Array.isArray(data)) return data;
    else if (Array.isArray(data.list)) return data.list;
    else if (Array.isArray(data.rooms)) return data.rooms;
    else if (Array.isArray(data.room_list)) return data.room_list;
    else if (Array.isArray(data.data)) return data.data;
    return [];
  }

  async function refreshLiveFromApi() {
    if (HOST !== 'link.bilibili.com' || statusPollBusy) return false;
    statusPollBusy = true;
    try {
      const json = await fetchJson(`${LIVE_LIST_API}?hit_ab=true&_=${Date.now()}`);
      if (!json || json.code !== 0 || !json.data) return false;
      const data = json.data;

      // 只采信"在播"这一侧：返回的房间标为直播中；没出现的不敢断言未开播
      // （hit_ab 的实际返回不稳定，曾出现空列表，若据此判离线会把整页刷成未开播）
      const hasShape = Array.isArray(data.rooms) || Array.isArray(data.list) || Array.isArray(data);
      if (!hasShape) return false;
      const rooms = pickRooms(data);
      if (!rooms.length) return false;

      const byRoom = new Map();
      const byName = new Map();
      rooms.forEach((it) => {
        const id = nativeItemId(it);
        if (id.r) byRoom.set(id.r, true);
        if (id.n) byName.set(id.n, true);
      });

      apiLive = { byRoom, byName, at: Date.now() };

      favs.forEach((f) => {
        if (f.r && byRoom.has(f.r)) f.live = true;
        else if (f.n && byName.has(f.n)) f.live = true;
      });
      if (favs.length) {
        const obj = {};
        obj[FAVS_KEY] = { ts: Date.now(), list: favs };
        storeSet(obj);
      }

      scheduleRun();
      return true;
    } catch (e) {
      if (!statusWarned) {
        statusWarned = true;
        console.warn('[直播排序] 状态轮询失败（只提示一次）：', e);
      }
      return false;
    } finally {
      statusPollBusy = false;
    }
  }

  // 按 uid 批量查状态：查的就是我们自己的 uid 集合，所以"在播/未开播"两边都权威
  const BATCH_STATUS_API = 'https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids';

  async function refreshStatusByUids() {
    const withUid = favs.filter((f) => f.uid && f.r);
    if (!withUid.length) return false;

    const liveMap = new Map(); // uid -> boolean
    const chunkSize = 50;
    for (let i = 0; i < withUid.length; i += chunkSize) {
      const part = withUid.slice(i, i + chunkSize);
      const params = part.map((f) => `uids[]=${encodeURIComponent(f.uid)}`).join('&');
      let json = null;
      try {
        json = await fetchJson(`${BATCH_STATUS_API}?${params}&_=${Date.now()}`);
      } catch (e) {
        return false;
      }
      if (!json || json.code !== 0 || !json.data) return false;
      const data = json.data;
      Object.keys(data).forEach((k) => {
        const it = data[k];
        if (!it) return;
        const uid = it.uid != null ? String(it.uid) : String(k);
        liveMap.set(uid, Number(it.live_status) >= 1);
      });
      if (i + chunkSize < withUid.length) await new Promise((r) => setTimeout(r, 120));
    }
    if (!liveMap.size) return false;

    liveMap.forEach((live, uid) => {
      const f = favs.find((x) => String(x.uid) === uid);
      if (f) f.live = live;
    });
    apiLive.at = Date.now();
    const obj = {};
    obj[FAVS_KEY] = { ts: Date.now(), list: favs };
    storeSet(obj);
    scheduleRun();
    return true;
  }

  /**
   * 每 60 秒自查一次状态：
   *  1. 页面组件数据可用 → 什么都不用做（B 站自己在更新）；
   *  2. 有 uid → 按 uid 批量查状态（双向权威，8 次请求/400 人）；
   *  3. 没有 uid → 用在播列表接口补"在播"（只做正向，不猜离线）；
   *  4. 都不可用 → 每 10 分钟自动整表重拉一次（拿全量 live_status）。
   */
  async function pollStatus(force) {
    if (HOST !== 'link.bilibili.com' || statusPollBusy) return;
    ensureNativeData();
    if (nativeStore) return;   // 页面数据可用，B 站自己在更新
    if (!favs.length) return;  // 还没拉过表、也没有页面数据，无从判断
    if (!force && Date.now() - statusPollAt < 45000) return;
    statusPollAt = Date.now();

    if (await refreshStatusByUids()) return;
    if (await refreshLiveFromApi()) return;

    if (Date.now() - autoRefetchAt > 10 * 60 * 1000) {
      autoRefetchAt = Date.now();
      await fetchAllFavs({ silent: true });
      scheduleRun();
    }
  }

  /** 返回 true 表示"原生数据级排序"生效（此时不要再去动 DOM）。 */
  function syncNative() {
    if (HOST !== 'link.bilibili.com' || cfg.takeover) {
      nativeRemoved = [];
      nativeActive = false;
      return false;
    }
    const store = ensureNativeData();
    if (!store) {
      nativeActive = false;
      return false;
    }
    const arr = store.arr;
    const entries = listEntries()
      .slice()
      .sort((a, b) => (a.live === b.live ? 0 : (a.live ? -1 : 1)));

    const sig = `${entries.map((e) => e.key).join('|')}#${blocked.map((b) => C.idKey(b)).join(',')}`;
    const refChanged = arr !== nativeArrRef;
    if (!refChanged && sig === nativeSig) return true;
    nativeSig = sig;
    nativeArrRef = arr;

    // 之前因为「永不显示」被摘掉的条目，先放回候选池再统一算一次
    const pool = arr.slice().concat(nativeRemoved);
    nativeRemoved = [];

    const byRoom = new Map();
    const byName = new Map();
    pool.forEach((it) => {
      const id = nativeItemId(it);
      if (id.r && !byRoom.has(id.r)) byRoom.set(id.r, it);
      if (id.n && !byName.has(id.n)) byName.set(id.n, it);
    });

    const used = new Set();
    const desired = [];
    entries.forEach((entry) => {
      const hit = (entry.r && byRoom.get(entry.r)) || (entry.n && byName.get(entry.n));
      if (hit && !used.has(hit)) {
        used.add(hit);
        desired.push(hit);
      }
    });
    pool.forEach((it) => {
      if (used.has(it)) return;
      if (isBlocked(nativeItemId(it))) {
        nativeRemoved.push(it);
        return;
      }
      used.add(it);
      desired.push(it);
    });

    const same = desired.length === arr.length && desired.every((it, i) => it === arr[i]);
    if (same) {
      nativeActive = true;
      return true;
    }

    try {
      arr.splice(0, arr.length, ...desired);
    } catch (e) {
      console.warn('[直播排序] 原生数据重排出错：', e);
      nativeActive = false;
      return false;
    }
    nativeActive = true;
    return true;
  }

  // ---------------------------------------------------------------- 面板
  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function regionsText() {
    if (nativeActive) return '原生模式：B 站原版界面，已按你的顺序排列';
    if (cfg.takeover && HOST === 'link.bilibili.com') return '自绘模式（与 B 站原版界面有差异，仅作兜底）';
    if (!lastLists.length) return '没找到直播区域';
    const groups = [];
    lastLists.forEach((list) => {
      const prev = groups[groups.length - 1];
      if (prev && prev.label === list.label) prev.count += list.kids.length;
      else groups.push({ label: list.label, count: list.kids.length });
    });
    return groups.map((g) => `${g.label} ${g.count} 张`).join(' · ');
  }

  function updatePanel() {
    if (!ui.stat) return;
    const total = lastLists.reduce((n, l) => n + l.kids.length, 0);
    if (nativeActive) setText(ui.stat, '原生模式');
    else if (cfg.takeover && HOST === 'link.bilibili.com') setText(ui.stat, '自绘模式');
    else setText(ui.stat, lastLists.length ? `${lastLists.length} 个区域 · ${total} 张` : '未识别');
    setText(ui.regions, regionsText());
    setText(ui.record, order.length ? `已保存 ${order.length} 个顺序` : '还没保存顺序');
    if (ui.unlearn) ui.unlearn.hidden = !learned.length;
    if (ui.takeover) setText(ui.takeover, cfg.takeover ? '自绘九宫格：开' : '自绘九宫格：关');

    if (!editMode && !pickMode) {
      if (nativeActive) {
        setText(ui.tip, '原生模式：界面就是 B 站原版，顺序已生效。用「排序列表」调整。');
      } else if (cfg.takeover && HOST === 'link.bilibili.com') {
        setText(ui.tip, '自绘模式：卡片是扩展画的，和原版有差异；点「自绘九宫格：关」可还原原版界面。');
      } else if (HOST === 'link.bilibili.com') {
        setText(ui.tip, '原生模式还没生效（没找到页面组件数据），当前只能页内排序；试试刷新页面。');
      } else {
        setText(ui.tip, lastLists.length
          ? '点「开始拖动排序」，然后拖动卡片；也能点选卡片后按 ← → 调整。'
          : '没找到直播区域：点「标记区域」，再点一下任意一张直播间卡片。');
      }
    }
  }

  function persistCfg() {
    const obj = {};
    obj[CFG_KEY] = {
      panelOpen: cfg.panelOpen,
      unknownFirst: cfg.unknownFirst,
      share: cfg.share,
      takeover: cfg.takeover,
      takeoverChosen: cfg.takeoverChosen,
    };
    storeSet(obj);
  }

  function setPanelOpen(open) {
    cfg.panelOpen = !!open;
    persistCfg();
    if (ui.panel) ui.panel.hidden = !open;
    if (ui.fab) ui.fab.hidden = open;
  }

  function applyPanelPos(pos) {
    if (!ui.panel || !pos) return;
    ui.panel.style.left = `${Math.max(0, pos.left)}px`;
    ui.panel.style.top = `${Math.max(0, pos.top)}px`;
    ui.panel.style.right = 'auto';
    ui.panel.style.bottom = 'auto';
  }

  function buildPanel() {
    if (document.getElementById(PANEL_ID)) return;

    const panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.className = 'lp-ls-panel';
    panel.innerHTML = [
      '<div class="lp-ls-head" id="lp-ls-head">',
      '  <span class="lp-ls-logo">⇅</span>',
      '  <span class="lp-ls-name">直播排序</span>',
      '  <span class="lp-ls-stat" id="lp-ls-stat">识别中…</span>',
      '  <button type="button" class="lp-ls-min" id="lp-ls-min" title="收起">–</button>',
      '</div>',
      '<div class="lp-ls-body">',
      '  <div class="lp-ls-regions" id="lp-ls-regions">识别中…</div>',
      '  <button type="button" class="lp-ls-btn lp-ls-primary" id="lp-ls-edit">开始拖动排序</button>',
      '  <div class="lp-ls-btns">',
      '    <button type="button" class="lp-ls-btn" id="lp-ls-list-open">排序列表</button>',
      '    <button type="button" class="lp-ls-btn" id="lp-ls-fetch">拉取关注</button>',
      '  </div>',
      '  <div class="lp-ls-btns">',
      '    <button type="button" class="lp-ls-btn" id="lp-ls-learn">标记区域</button>',
      '    <button type="button" class="lp-ls-btn lp-ls-danger" id="lp-ls-clear">清空顺序</button>',
      '  </div>',
      '  <div class="lp-ls-btns">',
      '    <button type="button" class="lp-ls-btn" id="lp-ls-takeover" hidden>接管九宫格</button>',
      '    <button type="button" class="lp-ls-btn" id="lp-ls-unlearn" hidden>取消标记</button>',
      '  </div>',
      '  <div class="lp-ls-opts">',
      '    <label><input type="checkbox" id="lp-ls-share"> 两个页面同步排序</label>',
      '    <label><input type="checkbox" id="lp-ls-unfirst"> 新卡片排到最前</label>',
      '  </div>',
      '  <div class="lp-ls-record" id="lp-ls-record"></div>',
      '  <div class="lp-ls-tip" id="lp-ls-tip"></div>',
      '</div>',
    ].join('');

    const fab = document.createElement('button');
    fab.type = 'button';
    fab.id = FAB_ID;
    fab.className = 'lp-ls-fab';
    fab.textContent = '⇅ 直播排序';

    const mount = document.documentElement || document.body;
    mount.appendChild(panel);
    mount.appendChild(fab);

    ui.panel = panel;
    ui.fab = fab;
    ui.head = panel.querySelector('#lp-ls-head');
    ui.stat = panel.querySelector('#lp-ls-stat');
    ui.regions = panel.querySelector('#lp-ls-regions');
    ui.record = panel.querySelector('#lp-ls-record');
    ui.tip = panel.querySelector('#lp-ls-tip');
    ui.min = panel.querySelector('#lp-ls-min');
    ui.edit = panel.querySelector('#lp-ls-edit');
    ui.listOpen = panel.querySelector('#lp-ls-list-open');
    ui.fetchBtn = panel.querySelector('#lp-ls-fetch');
    ui.learn = panel.querySelector('#lp-ls-learn');
    ui.clear = panel.querySelector('#lp-ls-clear');
    ui.unlearn = panel.querySelector('#lp-ls-unlearn');
    ui.takeover = panel.querySelector('#lp-ls-takeover');
    ui.share = panel.querySelector('#lp-ls-share');
    ui.unfirst = panel.querySelector('#lp-ls-unfirst');

    ui.share.checked = !!cfg.share;
    ui.unfirst.checked = !!cfg.unknownFirst;
    setPanelOpen(cfg.panelOpen !== false);

    ui.edit.addEventListener('click', (e) => { e.stopPropagation(); setEditMode(!editMode); });
    ui.listOpen.addEventListener('click', (e) => { e.stopPropagation(); toggleList(); });
    ui.fetchBtn.addEventListener('click', (e) => { e.stopPropagation(); fetchAllFavs(); });
    ui.learn.addEventListener('click', (e) => { e.stopPropagation(); setPickMode(!pickMode); });
    ui.clear.addEventListener('click', (e) => { e.stopPropagation(); clearOrder(); });
    ui.unlearn.addEventListener('click', (e) => { e.stopPropagation(); unlearnRegions(); });
    if (ui.takeover) {
      ui.takeover.hidden = HOST !== 'link.bilibili.com';
      ui.takeover.addEventListener('click', (e) => {
        e.stopPropagation();
        cfg.takeover = !cfg.takeover;
        cfg.takeoverChosen = true;
        persistCfg();
        run();
      });
    }
    ui.share.addEventListener('change', () => {
      cfg.share = ui.share.checked;
      persistCfg();
      loadOrder().then(() => { run(); });
    });
    ui.unfirst.addEventListener('change', () => {
      cfg.unknownFirst = ui.unfirst.checked;
      persistCfg();
      scheduleRun();
    });
    ui.min.addEventListener('click', (e) => { e.stopPropagation(); setPanelOpen(false); });
    fab.addEventListener('click', (e) => { e.stopPropagation(); setPanelOpen(true); });

    let savedPos = null;
    try { savedPos = JSON.parse(localStorage.getItem(POS_KEY + HOST) || 'null'); } catch (e) { /* ignore */ }
    if (savedPos && typeof savedPos.left === 'number') applyPanelPos(savedPos);

    ui.head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest && e.target.closest('button')) return;
      const rect = panel.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const ox = rect.left;
      const oy = rect.top;
      let moved = false;
      panel.classList.add('lp-ls-moving');

      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
        moved = true;
        applyPanelPos({ left: ox + dx, top: oy + dy });
      };
      const onUp = () => {
        panel.classList.remove('lp-ls-moving');
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        if (!moved) return;
        const r = panel.getBoundingClientRect();
        try { localStorage.setItem(POS_KEY + HOST, JSON.stringify({ left: r.left, top: r.top })); }
        catch (err) { /* ignore */ }
      };
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onUp, true);
      e.preventDefault();
      e.stopPropagation();
    });
  }

  // ------------------------------------------------------------ 编辑模式
  function setEditMode(on) {
    editMode = !!on;
    if (editMode && pickMode) setPickMode(false);
    document.documentElement.classList.toggle('lp-ls-edit', editMode);
    if (ui.edit) ui.edit.textContent = editMode ? '结束拖动排序' : '开始拖动排序';
    if (editMode) {
      setText(ui.tip, '拖动卡片排序；也可点选一张卡片后按 ← → 调整。松手即保存。');
      run();
    } else {
      selected = null;
      document.querySelectorAll('.lp-ls-selected').forEach((el) => el.classList.remove('lp-ls-selected'));
      setText(ui.tip, '点「开始拖动排序」即可调整顺序。');
      refreshBadges();
      updatePanel();
    }
  }

  // ------------------------------------------------------------ 标记区域
  function setPickMode(on) {
    pickMode = !!on;
    if (pickMode && editMode) setEditMode(false);
    document.documentElement.classList.toggle('lp-ls-pick', pickMode);
    if (ui.learn) ui.learn.textContent = pickMode ? '取消标记' : '标记区域';
    if (pickMode) {
      setText(ui.tip, '把鼠标移到任意一张直播间卡片上（会高亮），点一下它所在的区域。Esc 取消。');
    } else {
      if (hoverEl) { hoverEl.classList.remove('lp-ls-hover'); hoverEl = null; }
      updatePanel();
    }
  }

  function cssPath(el) {
    const parts = [];
    let node = el;
    let depth = 0;
    while (node && node.nodeType === 1 && depth++ < 12) {
      const tag = String(node.tagName || '').toLowerCase();
      if (!tag) break;
      if (node.id && /^[A-Za-z][\w-]*$/.test(node.id)) {
        parts.unshift(`${tag}#${node.id}`);
        break;
      }
      const tokens = Array.from(node.classList || [])
        .filter((c) => /^[A-Za-z][\w-]*$/.test(c) && !/^lp-ls/.test(c))
        .slice(0, 6);
      let chosen = null;
      for (const token of tokens) {
        let count = 0;
        try { count = document.querySelectorAll(`${tag}.${token}`).length; } catch (e) { count = 0; }
        if (count === 1) { chosen = `${tag}.${token}`; break; }
      }
      if (chosen) { parts.unshift(chosen); break; }
      const parent = node.parentElement;
      const idx = parent ? Array.from(parent.children).indexOf(node) + 1 : 1;
      parts.unshift(`${tag}:nth-child(${idx})`);
      node = parent;
    }
    return parts.join(' > ');
  }

  function commonCardClass(kids) {
    if (!kids.length) return null;
    const counts = new Map();
    kids.forEach((kid) => {
      const seen = new Set();
      C.classTokens(kid).forEach((token) => {
        if (!/^[A-Za-z]/.test(token)) return;
        if (/^lp-ls/.test(token)) return;
        if (seen.has(token)) return;
        seen.add(token);
        counts.set(token, (counts.get(token) || 0) + 1);
      });
    });
    let best = null;
    counts.forEach((count, token) => {
      if (count < kids.length) return;
      if (!best || token.length > best.length) best = token;
    });
    return best;
  }

  function guessContainerFrom(target) {
    const boundary = { stopAt: isBoundary };
    const byAnchor = C.levelFrom(target, Object.assign({ requireRoom: false, allowText: true }, boundary));
    if (byAnchor) return byAnchor.container;

    let node = target;
    let depth = 0;
    while (node && node.nodeType === 1 && depth++ < 8) {
      const kids = C.cardKids(node, { requireRoom: false, allowText: true });
      if (kids.length >= 2) return node;
      node = node.parentElement;
    }
    return target.parentElement || null;
  }

  function saveLearned(container) {
    const kids = C.cardKids(container, { requireRoom: false, allowText: true });
    if (kids.length < 2) return false;
    const region = {
      sel: cssPath(container),
      cardClass: commonCardClass(kids),
      label: '已标记区域',
    };
    learned = learned.filter((r) => r.sel !== region.sel).concat([region]).slice(-4);
    storeGet([LEARNED_KEY]).then((res) => {
      const all = res[LEARNED_KEY] || {};
      all[HOST] = learned;
      const obj = {};
      obj[LEARNED_KEY] = all;
      return storeSet(obj);
    });
    return true;
  }

  function unlearnRegions() {
    learned = [];
    const obj = {};
    const all = {};
    all[HOST] = [];
    obj[LEARNED_KEY] = all;
    storeSet(obj);
    run();
    updatePanel();
  }

  // ---------------------------------------------------------------- 拖拽
  function hitList(target) {
    for (let i = 0; i < lastLists.length; i++) {
      const list = lastLists[i];
      for (let j = 0; j < list.kids.length; j++) {
        const kid = list.kids[j];
        if (kid === target || kid.contains(target)) return { list, kid };
      }
    }
    return null;
  }

  function detectAxis(kids) {
    if (kids.length < 2) return true;
    return Math.abs(kids[0].offsetTop - kids[1].offsetTop) < 6;
  }

  function placeRelative(container, item, over, after, opts) {
    if (!item || !over || item === over) return;
    const kids = C.cardKids(container, opts).filter((k) => k !== item);
    const idx = kids.indexOf(over);
    if (idx < 0) return;
    const ref = after ? (kids[idx + 1] || over.nextSibling) : over;
    if (ref === item) return;
    try { container.insertBefore(item, ref || null); } catch (e) { /* ignore */ }
  }

  function persistList(container, opts) {
    const kids = C.cardKids(container, opts);
    const ids = kids.map((el) => identify(el, opts));
    if (ids.length < 2) return;
    ids.forEach(rememberName);
    order = C.mergeOrder(ids, order, 1000);
    const obj = {};
    obj[orderKey()] = order;
    storeSet(obj);
    if (namesDirty) flushNames();
    updatePanel();
  }

  function finishDrag() {
    if (!drag) return;
    const d = drag;
    drag = null;
    document.documentElement.classList.remove('lp-ls-drag-active');
    if (d.item) d.item.classList.remove('lp-ls-dragging');
    if (!d.moved) return;

    suppressClickUntil = Date.now() + 400;
    persistList(d.container, d.opts);
    scheduleRun();
    scheduleBadges();
  }

  function clearOrder() {
    if (!window.confirm('清空保存的顺序？（只清本地记录，随时可以重新拖）')) return;
    order = [];
    const obj = {};
    obj[orderKey()] = [];
    storeSet(obj);
    updatePanel();
    scheduleRun();
  }

  // ------------------------------------------------------------- 点选移动
  function selectCard(hit) {
    if (selected && selected.kid !== hit.kid) selected.kid.classList.remove('lp-ls-selected');
    selected = { kid: hit.kid, list: hit.list };
    hit.kid.classList.add('lp-ls-selected');
    const name = C.identityOf(hit.kid).n || C.identityOf(hit.kid).r || '这张卡片';
    setText(ui.tip, `已选中「${name}」：按 ← → 或 ↑ ↓ 调整位置，Esc 取消选中。`);
    refreshBadges();
  }

  function moveSelected(delta) {
    if (!selected) return false;
    const opts = listOpts(selected.list);
    const kids = C.cardKids(selected.list.container, opts);
    const from = kids.indexOf(selected.kid);
    if (from < 0) return false;
    const to = Math.max(0, Math.min(kids.length - 1, from + delta));
    if (to === from) return false;
    const target = kids[to];
    const ref = delta > 0 ? target.nextSibling : target;
    try { selected.list.container.insertBefore(selected.kid, ref || null); } catch (e) { return false; }
    persistList(selected.list.container, opts);
    scheduleBadges();
    return true;
  }

  // ------------------------------------------------------------- 事件绑定
  document.addEventListener('pointerdown', (e) => {
    if (!editMode || e.button !== 0 || drag) return;
    if (isPanelEvent(e.target)) return;
    const hit = hitList(e.target);
    if (!hit) return;
    const opts = listOpts(hit.list);
    const kids = C.cardKids(hit.list.container, opts);
    if (kids.length < 2) return;
    drag = {
      container: hit.list.container,
      item: hit.kid,
      opts,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      horizontal: detectAxis(kids),
    };
  }, true);

  document.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.moved) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 6) return;
      drag.moved = true;
      drag.item.classList.add('lp-ls-dragging');
      document.documentElement.classList.add('lp-ls-drag-active');
    }
    e.preventDefault();

    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el) return;

    const kids = C.cardKids(drag.container, drag.opts).filter((k) => k !== drag.item);
    let over = null;
    for (let i = 0; i < kids.length; i++) {
      if (kids[i].contains(el)) { over = kids[i]; break; }
    }
    if (!over) return;

    const rect = over.getBoundingClientRect();
    if (!rect.width && !rect.height) return;

    const sameRow = Math.abs(over.offsetTop - drag.item.offsetTop) < 4;
    const after = (drag.horizontal && sameRow)
      ? e.clientX > rect.left + rect.width / 2
      : e.clientY > rect.top + rect.height / 2;

    placeRelative(drag.container, drag.item, over, after, drag.opts);
    scheduleBadges();
  }, { capture: true, passive: false });

  document.addEventListener('pointerup', finishDrag, true);
  document.addEventListener('pointercancel', finishDrag, true);
  window.addEventListener('blur', finishDrag);

  // 列表行拖拽（与页面卡片拖拽互不干扰）
  document.addEventListener('pointermove', (e) => {
    if (!listDrag || !listBody) return;
    if (!listDrag.moved) {
      if (Math.abs(e.clientY - listDrag.startY) < 4) return;
      listDrag.moved = true;
      listDrag.row.classList.add('lp-ls-row-dragging');
    }
    const rows = Array.from(listBody.children);
    let over = null;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row === listDrag.row) continue;
      const rect = row.getBoundingClientRect();
      if (!rect.height) continue;
      if (e.clientY >= rect.top && e.clientY <= rect.top + rect.height) { over = row; break; }
    }
    if (!over) return;
    const rect = over.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    listBody.insertBefore(listDrag.row, after ? over.nextSibling : over);
  }, { capture: true, passive: false });

  document.addEventListener('pointerup', () => {
    if (!listDrag) return;
    const d = listDrag;
    listDrag = null;
    d.row.classList.remove('lp-ls-row-dragging');
    if (!d.moved) return;
    commitListOrderFromDom();
  }, true);

  document.addEventListener('click', (e) => {
    if (Date.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  // 编辑模式下点卡片 = 选中它（不跳转）
  document.addEventListener('click', (e) => {
    if (!editMode || pickMode) return;
    if (isPanelEvent(e.target)) return;
    const hit = hitList(e.target);
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    selectCard(hit);
  }, true);

  document.addEventListener('dragstart', (e) => {
    if (editMode && e.target.closest && e.target.closest('.lp-ls-card')) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  // 标记区域：悬停高亮候选区域
  document.addEventListener('mousemove', (e) => {
    if (!pickMode) return;
    if (isPanelEvent(e.target)) return;
    const next = guessContainerFrom(e.target);
    if (next === hoverEl) return;
    if (hoverEl) hoverEl.classList.remove('lp-ls-hover');
    hoverEl = next;
    if (hoverEl) hoverEl.classList.add('lp-ls-hover');
  }, true);

  document.addEventListener('click', (e) => {
    if (!pickMode) return;
    if (isPanelEvent(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    const container = guessContainerFrom(e.target);
    const ok = container ? saveLearned(container) : false;
    setPickMode(false);
    if (ok) {
      setEditMode(true);
      setText(ui.tip, '已记住这个区域，直接拖动卡片即可；两个页面同步。');
    } else {
      run();
      setText(ui.tip, '没能记住这个区域，换一张卡片再试一次。');
    }
  }, true);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (pickMode) { setPickMode(false); return; }
      if (listOpen) { toggleList(false); return; }
      if (selected) {
        selected.kid.classList.remove('lp-ls-selected');
        selected = null;
        setText(ui.tip, '拖动卡片排序；也可点选一张卡片后按 ← → 调整。松手即保存。');
        return;
      }
      if (editMode) setEditMode(false);
      return;
    }
    if (listOpen && listSelectedKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      e.stopPropagation();
      moveListRow(e.key === 'ArrowUp' ? -1 : 1);
      return;
    }
    if (!editMode || !selected) return;
    const steps = {
      ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1,
      Home: -1e9, End: 1e9,
    };
    if (!(e.key in steps)) return;
    e.preventDefault();
    e.stopPropagation();
    moveSelected(steps[e.key]);
  }, true);

  // ---------------------------------------------------------------- 观察
  function loadOrder() {
    return storeGet([orderKey()]).then((res) => {
      const current = C.migrateOrder(res[orderKey()] || []);
      if (!cfg.share || current.length) return current;
      // 从「按页面分开存」的旧记录里合并一次
      return storeGetAll().then((all) => {
        const keys = Object.keys(all || {}).filter((k) => k.indexOf(ORDER_PREFIX) === 0 && k !== orderKey());
        let acc = [];
        keys.forEach((k) => { acc = C.mergeOrder(C.migrateOrder(all[k]), acc, 1000); });
        if (acc.length) {
          const obj = {};
          obj[orderKey()] = acc;
          storeSet(obj);
          console.info('[直播排序] 已把旧的分页顺序合并成共用顺序');
        }
        return acc;
      });
    }).then((o) => {
      // 顺手把历史数据里"同一主播多条记录"合并掉，避免列表重复
      const before = (o || []).length;
      const merged = C.dedupeIds((o || []).map((e) => ({ id: { n: e.n, r: e.r } })))
        .map((e) => ({ n: e.n, r: e.r }));
      order = merged;
      if (merged.length !== before) {
        const obj = {};
        obj[orderKey()] = merged;
        storeSet(obj);
      }
      return merged;
    });
  }

  function installWatchers() {
    const mo = new MutationObserver(() => {
      if (mutating || drag) return;
      scheduleRun();
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });

    const onRouteChange = () => { loadOrder().then(scheduleRun); };
    window.addEventListener('hashchange', onRouteChange);
    window.addEventListener('popstate', onRouteChange);

    window.addEventListener('scroll', scheduleBadges, true);
    window.addEventListener('resize', scheduleBadges);

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) { scheduleRun(); scheduleBadges(); pollStatus(); }
    });

    // 页面切回来/每分钟自查一次直播状态（读不到页面数据时走轻量接口）
    setInterval(() => { pollStatus(); }, 60000);

    setInterval(() => {
      if (document.hidden || drag) return;
      scheduleRun();
    }, 2500);
  }

  // ---------------------------------------------------------------- 启动
  function boot() {
    storeGet([CFG_KEY]).then((cfgRes) => {
      const saved = cfgRes[CFG_KEY] || {};
      if (typeof saved.panelOpen === 'boolean') cfg.panelOpen = saved.panelOpen;
      if (typeof saved.unknownFirst === 'boolean') cfg.unknownFirst = saved.unknownFirst;
      if (typeof saved.share === 'boolean') cfg.share = saved.share;
      if (typeof saved.takeoverChosen === 'boolean') cfg.takeoverChosen = saved.takeoverChosen;
      if (typeof saved.takeover === 'boolean') cfg.takeover = saved.takeover;
      // 旧版本默认开着自绘；没被用户主动选过就一次性迁回原生模式（= B 站原版界面）
      if (!cfg.takeoverChosen && cfg.takeover) cfg.takeover = false;

      return Promise.all([
        loadOrder(),
        storeGet([LEARNED_KEY]),
        storeGet([NAMES_KEY]),
        storeGet([FAVS_KEY]),
        storeGet([BLOCKED_KEY]),
      ]);
    }).then(([, learnedRes, namesRes, favsRes, blockedRes]) => {
      learned = (learnedRes[LEARNED_KEY] || {})[HOST] || [];
      Object.assign(names, namesRes[NAMES_KEY] || {});

      const favData = favsRes[FAVS_KEY] || {};
      const rawFavs = Array.isArray(favData.list) ? favData.list : [];
      const coverByRoom = new Map();
      const coverByName = new Map();
      const uidByRoom = new Map();
      rawFavs.forEach((f) => {
        if (!f) return;
        if (f.r) {
          if (f.cover) coverByRoom.set(String(f.r), f.cover);
          if (f.uid != null) uidByRoom.set(String(f.r), String(f.uid));
        }
        if (f.n && f.cover) coverByName.set(C.normalizeName(f.n), f.cover);
      });
      favs = C.dedupeIds(rawFavs.map((f) => ({
        id: { n: f.n, r: f.r },
        live: f.live,
        face: f.face,
      }))).map((e) => ({
        n: e.n,
        r: e.r,
        uid: (e.r && uidByRoom.get(e.r)) || null,
        live: e.live,
        face: e.face,
        cover: (e.r && coverByRoom.get(e.r)) || (e.n && coverByName.get(e.n)) || null,
      }));
      favsTs = favData.ts || 0;
      favs.forEach((f) => { if (f.n && f.r) names[f.n] = f.r; });

      const blockedData = blockedRes[BLOCKED_KEY] || {};
      blocked = C.dedupeIds((blockedData.list || []).map((b) => ({ id: { n: b.n, r: b.r } })))
        .map((e) => ({ n: e.n, r: e.r }));

      buildPanel();
      installWatchers();
      editingReady = true;
      [0, 500, 1500, 3000].forEach((t) => setTimeout(run, t));
      // 读不到页面组件数据时，尽早自查一次状态，免得要手动拉取
      setTimeout(pollStatus, 1500);
    }).catch((e) => {
      console.warn('[直播排序] 启动失败：', e);
    });
  }

  // 排错用：控制台执行 __lpLiveSort.diagnose()
  window.__lpLiveSort = {
    diagnose() {
      let anchors = 0;
      try { anchors = document.querySelectorAll('a[href*="live.bilibili.com/"]').length; } catch (e) { /* ignore */ }
      return {
        host: HOST,
        orderKey: orderKey(),
        anchors,
        lists: lastLists.map((l) => ({
          source: l.source,
          label: l.label,
          cards: l.kids.length,
          cls: String(l.container.className || '').slice(0, 90),
        })),
        order: order.slice(0, 40),
        orderSize: order.length,
        favsCount: favs.length,
        favsTs,
        blockedCount: blocked.length,
        blocked: blocked.map((b) => ({ n: b.n, r: b.r })),
        listRows: listEntries().slice(0, 12).map((e) => ({ n: e.n, r: e.r, onPage: e.onPage, live: e.live })),
        learned: learned.map((r) => ({ sel: r.sel, cardClass: r.cardClass })),
        editMode,
        pickMode,
        nativeMode: nativeActive,
        mode: cfg.takeover ? 'takeover' : (nativeActive ? 'native' : 'dom'),
        takeover: !!cfg.takeover,
        liveKnown: liveStatus.byRoom.size,
        statusSource: nativeStore ? 'page' : (apiLive.at ? 'api' : 'snapshot'),
        selected: selected ? (C.identityOf(selected.kid).n || C.identityOf(selected.kid).r) : null,
      };
    },
    run() { run(); return 'ok'; },
    edit(on) { setEditMode(!!on); return editMode; },
    list(on) { return toggleList(on === undefined ? undefined : !!on); },
    takeover(on) { cfg.takeover = !!on; cfg.takeoverChosen = true; persistCfg(); run(); return cfg.takeover; },
    unknownFirst(on) { cfg.unknownFirst = !!on; persistCfg(); run(); return cfg.unknownFirst; },
    pollStatus(force) { return pollStatus(!!force); },
    fetch() { return fetchAllFavs(); },
    block(name) { return blockId({ n: name, r: null }); },
    unblock(name) { return unblockId({ n: name, r: null }); },
    learn() { setPickMode(true); return '点击一张卡片以标记区域'; },
    clear() {
      order = [];
      const obj = {};
      obj[orderKey()] = [];
      storeSet(obj);
      run();
      return 'cleared';
    },
  };

  boot();
})();
