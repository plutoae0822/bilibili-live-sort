/*!
 * bilibili-live-sort · core.js
 * 与框架无关的纯逻辑：认出"主播直播间小卡片"、算顺序、按顺序重排。
 *
 * 主播的身份用"双键"表示：{ n: 昵称, r: 直播间号 }，只要任意一个对上就认为是同一个人。
 * 这样动态页（div 卡片、常只有昵称）和关注页（a 链接、常有房间号）能互相对齐。
 *
 * 只依赖节点通用属性（children / parentElement / getAttribute / className /
 * textContent / insertBefore），不调用 document 级 API，可在 Node 里用极简 DOM 桩测。
 */
(function (root) {
  'use strict';

  const LIVE_ROOM_RE = /(?:^|\/\/)(?:www\.)?live\.bilibili\.com\/(?:h5\/)?(\d{2,})/i;
  const UNAME_HINT_RE = /(uname|user-?name|nickname)/i;
  const NOISE_TEXT_RE = /^(直播中|未开播|已开播|已关注|关注|更多|全部|查看全部|进入直播间|加载中|刷新)$/;
  const MAX_SCAN = 600;   // 单个卡片内最多扫多少个节点
  const MAX_DEPTH = 16;   // 向上找父容器最多爬几层

  const isEl = (n) => !!n && (n.nodeType === 1 || typeof n.tagName === 'string');
  const childrenOf = (n) => (n && n.children ? Array.prototype.slice.call(n.children) : []);
  const collapse = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

  /**
   * 昵称规范化：全角空格、零宽字符、换行、首尾引号空格都会让同一个主播对不上，
   * 统一在这里处理，保证"接口来的名字"和"页面上抓到的名字"能匹配。
   */
  function normalizeName(raw) {
    return String(raw == null ? '' : raw)
      .replace(/[\u200b-\u200f\ufeff]/g, '')
      .replace(/[\u3000\s]+/g, '')
      .replace(/^["'“”「」]+|["'“”「」]+$/g, '')
      .trim();
  }

  function attrOf(node, name) {
    if (!node || typeof node.getAttribute !== 'function') return null;
    try { return node.getAttribute(name); } catch (e) { return null; }
  }

  function classTokens(el) {
    const raw = el && el.className;
    if (!raw || typeof raw !== 'string') return [];
    return raw.split(/\s+/).filter(Boolean);
  }

  function hasClassToken(el, token) {
    if (!token) return false;
    return classTokens(el).indexOf(token) >= 0;
  }

  /** 在元素子树里找直播间号：<a href> 优先，其次 data-* 标记。 */
  function roomIdOf(el) {
    if (!isEl(el)) return null;
    const queue = [el];
    let head = 0;
    let guard = 0;
    while (head < queue.length && guard++ < MAX_SCAN) {
      const node = queue[head++];
      if (!isEl(node)) continue;
      const href = attrOf(node, 'href');
      if (href) {
        const m = String(href).match(LIVE_ROOM_RE);
        if (m) return m[1];
      }
      const ds = node.dataset;
      if (ds) {
        const raw = ds.roomId || ds.roomid || ds.liveId || ds.liveid || ds.rid || ds.room;
        if (raw && /^\d{2,}$/.test(String(raw))) return String(raw);
      }
      const kids = childrenOf(node);
      for (let i = 0; i < kids.length; i++) queue.push(kids[i]);
    }
    return null;
  }

  /**
   * 主播昵称：优先 class 里带 uname / user-name / nickname 的元素，
   * 其次头像 alt（B 站头像 alt 一般就是昵称）。
   */
  function unameOf(el) {
    if (!isEl(el)) return null;
    const stack = [el];
    let guard = 0;
    while (stack.length && guard++ < MAX_SCAN) {
      const node = stack.pop();
      if (!isEl(node)) continue;
      if (UNAME_HINT_RE.test(node.className || '')) {
        const txt = normalizeName(node.textContent);
        if (txt && txt.length <= 30) return txt;
      }
      const kids = childrenOf(node);
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }

    const altStack = [el];
    guard = 0;
    while (altStack.length && guard++ < MAX_SCAN) {
      const node = altStack.pop();
      if (!isEl(node)) continue;
      const alt = attrOf(node, 'alt');
      if (alt) {
        const txt = normalizeName(alt);
        if (txt && txt.length <= 30) return txt;
      }
      const kids = childrenOf(node);
      for (let i = kids.length - 1; i >= 0; i--) altStack.push(kids[i]);
    }
    return null;
  }

  /**
   * 实在没有昵称类名时，从卡片里挑一个"最像昵称"的叶子文本：
   * 长度 1~24、不是纯数字/人数、不是"直播中"这类噪音。
   */
  function textNameOf(el) {
    if (!isEl(el)) return null;
    const leaves = [];
    const stack = [el];
    let guard = 0;
    while (stack.length && guard++ < MAX_SCAN) {
      const node = stack.pop();
      if (!isEl(node)) continue;
      const kids = childrenOf(node);
      if (!kids.length) {
        const txt = collapse(node.textContent);
        if (txt) leaves.push(txt);
        continue;
      }
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    for (let i = 0; i < leaves.length; i++) {
      const t = leaves[i];
      if (t.length < 1 || t.length > 24) continue;
      if (/^[\d\s.·万+%,，]+$/.test(t)) continue;
      if (NOISE_TEXT_RE.test(t)) continue;
      return normalizeName(t);
    }
    return null;
  }

  /** 主播身份。opts.allowText 时，实在没有昵称就退化用卡片里的首段可读文本。 */
  function identityOf(el, opts) {
    opts = opts || {};
    const r = roomIdOf(el);
    let n = unameOf(el);
    if (!n && opts.allowText) n = textNameOf(el);
    return { n: n || null, r: r || null };
  }

  function idKey(id) {
    if (!id) return '';
    return `${id.n ? 'n:' + id.n : ''}${id.r ? '|r:' + id.r : ''}`;
  }

  function isIdentity(id) {
    return !!(id && (id.n || id.r));
  }

  /**
   * parent 的直接子元素里，哪些算"一张直播间卡片"。
   * opts:
   *   requireRoom  默认 true：必须能找到直播间号（自动识别链路的保守设定）
   *   cardClass    记录的卡片类名（手动标记区域时用来精确圈定）
   *   allowText    允许纯文本兜底（仅手动标记时）
   *   cache        Map，跨调用缓存
   */
  function cardKids(parent, opts) {
    opts = opts || {};
    if (!parent) return [];
    const cache = opts.cache || null;
    if (cache && cache.has(parent)) return cache.get(parent);

    const requireRoom = opts.requireRoom !== false;
    const cardClass = opts.cardClass || null;
    const out = [];
    const seen = new Set();

    for (const child of childrenOf(parent)) {
      if (!isEl(child)) continue;
      if (cardClass && !hasClassToken(child, cardClass)) continue;
      const id = identityOf(child, { allowText: !!opts.allowText });
      if (!isIdentity(id)) continue;
      if (requireRoom && !id.r) continue;
      const key = idKey(id);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(child);
    }

    if (cache) cache.set(parent, out);
    return out;
  }

  /** 从元素向上找"卡片容器"：最近的、拥有 ≥2 张卡片的祖先。 */
  function levelFrom(el, opts) {
    opts = opts || {};
    let node = el;
    let depth = 0;
    while (node && depth++ < MAX_DEPTH) {
      if (opts.stopAt && opts.stopAt(node)) return null;
      const kids = cardKids(node, opts);
      if (kids.length >= 2) return { container: node, kids };
      node = node.parentElement || null;
    }
    return null;
  }

  function levelFromAnchor(anchor, opts) {
    if (!anchor) return null;
    return levelFrom(anchor.parentElement || null, opts);
  }

  /**
   * 目标顺序：已记录的按记录排，未记录的按当前 DOM 顺序接在后面（或最前）。
   * entries: [{ el, id, index }]，order: [{ n, r }]
   */
  function planOrder(entries, order, unknownFirst) {
    const byName = new Map();
    const byRoom = new Map();
    (order || []).forEach((entry, i) => {
      if (!entry) return;
      const name = entry.n ? normalizeName(entry.n) : null;
      if (name && !byName.has(name)) byName.set(name, i);
      if (entry.r && !byRoom.has(entry.r)) byRoom.set(String(entry.r), i);
    });

    const known = [];
    const unknown = [];
    entries.forEach((entry, i) => {
      const id = entry.id || {};
      const nameKey = id.n ? normalizeName(id.n) : null;
      const roomKey = id.r ? String(id.r) : null;
      const ranks = [];
      if (nameKey && byName.has(nameKey)) ranks.push(byName.get(nameKey));
      if (roomKey && byRoom.has(roomKey)) ranks.push(byRoom.get(roomKey));
      if (ranks.length) known.push({ entry, rank: Math.min.apply(null, ranks), index: i });
      else unknown.push({ entry, index: i });
    });

    known.sort((a, b) => (a.rank - b.rank) || (a.index - b.index));
    unknown.sort((a, b) => a.index - b.index);

    const seq = unknownFirst ? unknown.concat(known) : known.concat(unknown);
    return seq.map((x) => x.entry);
  }

  /** 把 container 里的卡片按 order 重排，非卡片元素原地不动。返回是否真的动了 DOM。 */
  function applyOrder(container, kids, order, opts) {
    opts = opts || {};
    if (!container || !kids || kids.length < 2 || !order || !order.length) return false;

    const idFn = opts.identityOf || identityOf;
    const entries = kids.map((el, i) => ({ el, id: idFn(el, opts), index: i }));
    const desired = planOrder(entries, order, !!opts.unknownFirst);

    let same = true;
    for (let i = 0; i < desired.length; i++) {
      if (desired[i].el !== kids[i]) { same = false; break; }
    }
    if (same) return false;

    const kidSet = new Set(kids);
    let p = 0;
    const target = childrenOf(container).map((el) => (kidSet.has(el) ? desired[p++].el : el));

    for (let i = 0; i < target.length; i++) {
      const cur = container.children[i];
      if (cur !== target[i]) container.insertBefore(target[i], cur || null);
    }
    return true;
  }

  /** 保存顺序时合并：本次拖出来的顺序在前，旧记录里没出现的接在后面。 */
  function mergeOrder(currentIds, previousOrder, limit) {
    const out = [];
    const seenKeys = new Set();
    const seenNames = new Set();
    const seenRooms = new Set();

    const push = (id) => {
      if (!id || (!id.n && !id.r)) return;
      const name = id.n ? normalizeName(id.n) : null;
      const room = id.r ? String(id.r) : null;
      if (name && seenNames.has(name)) return;
      if (room && seenRooms.has(room)) return;
      const key = idKey({ n: name, r: room });
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      if (name) seenNames.add(name);
      if (room) seenRooms.add(room);
      out.push({ n: name, r: room });
    };

    (currentIds || []).forEach(push);
    (previousOrder || []).forEach((e) => push({ n: e && e.n, r: e && e.r }));
    return out.slice(0, limit || 1000);
  }

  /** 兼容第一版存的字符串数组（'r12345' / 'n主播名'）。 */
  function migrateOrder(raw) {
    const out = [];
    (raw || []).forEach((item) => {
      if (!item) return;
      if (typeof item === 'string') {
        if (item.charAt(0) === 'r' && /^\d{2,}$/.test(item.slice(1))) out.push({ n: null, r: item.slice(1) });
        else if (item.charAt(0) === 'n' && item.length > 1) out.push({ n: item.slice(1), r: null });
        return;
      }
      if (typeof item === 'object') {
        const n = item.n ? normalizeName(item.n) : null;
        const r = item.r ? String(item.r) : null;
        if (n || r) out.push({ n, r });
      }
    });
    return out;
  }

  /**
   * 合并"同一个直播间"的多条记录：昵称或房间号任一重叠即视为同一条，
   * 并把缺的字段（房间号/昵称/直播状态）补齐。用来消除列表里的重复行。
   *
   * items: [{ id: { n, r }, onPage, live, face }]
   */
  function dedupeIds(items) {
    const out = [];
    const byRoom = new Map();
    const byName = new Map();

    (items || []).forEach((item) => {
      const id = (item && item.id) || {};
      const n = id.n ? normalizeName(id.n) : null;
      const r = id.r ? String(id.r) : null;
      if (!n && !r) return;

      let hit = null;
      if (r && byRoom.has(r)) hit = byRoom.get(r);
      if (!hit && n && byName.has(n)) {
        const cand = byName.get(n);
        // 昵称相同但两边房间号都有效且不同 → 认为是两个不同的直播间
        if (!(cand.r && r && cand.r !== r)) hit = cand;
      }

      if (!hit) {
        const entry = {
          n,
          r,
          onPage: !!(item && item.onPage),
          live: !!(item && item.live),
          face: (item && item.face) || null,
          cover: (item && item.cover) || null,
        };
        out.push(entry);
        if (r && !byRoom.has(r)) byRoom.set(r, entry);
        if (n && !byName.has(n)) byName.set(n, entry);
        return;
      }

      if (!hit.n && n) { hit.n = n; byName.set(n, hit); }
      if (!hit.r && r) { hit.r = r; byRoom.set(r, hit); }
      if (item && item.onPage) hit.onPage = true;
      if (item && item.live) hit.live = true;
      if (!hit.face && item && item.face) hit.face = item.face;
      if (!hit.cover && item && item.cover) hit.cover = item.cover;
    });

    return out;
  }

  const api = {
    LIVE_ROOM_RE,
    roomIdOf,
    unameOf,
    textNameOf,
    identityOf,
    idKey,
    isIdentity,
    cardKids,
    levelFrom,
    levelFromAnchor,
    classTokens,
    hasClassToken,
    normalizeName,
    dedupeIds,
    planOrder,
    applyOrder,
    mergeOrder,
    migrateOrder,
  };

  root.BPLiveSortCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
