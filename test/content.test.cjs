/*!
 * content.js 集成测试（v2）
 * 用假 DOM 把扩展装进 vm 沙箱，覆盖：
 *   A 动态页「正在直播」是 div 卡片（没有直播间链接）也能识别并排序
 *   B 编辑模式拖动 div 卡片，顺序落库
 *   C 关注页九宫格：点选标记 → 自动进入拖动 → 与动态页共用顺序
 *   D 第一版字符串顺序自动迁移到共用顺序
 *   E 页面上没有直播区域时不崩
 * 运行：node test/content.test.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');

// ================================================================ 假 DOM
function makeNode(tag) {
  const n = {};
  const classes = new Set();
  n.nodeType = 1;
  n.tagName = String(tag).toUpperCase();
  n.children = [];
  n.parentElement = null;
  n.dataset = {};
  n._text = '';
  n._attrs = {};
  n.style = {};
  n._rect = null;
  n.id = '';
  n.hidden = false;
  n._handlers = {};
  n._classes = classes;

  Object.defineProperty(n, 'className', {
    get() { return [...classes].join(' '); },
    set(v) {
      classes.clear();
      String(v).split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
  });

  n.classList = {
    add: (...cs) => cs.forEach((c) => c && classes.add(c)),
    remove: (...cs) => cs.forEach((c) => classes.delete(c)),
    contains: (c) => classes.has(c),
    toggle: (c, force) => {
      const on = force === undefined ? !classes.has(c) : !!force;
      if (on) classes.add(c); else classes.delete(c);
      return on;
    },
    get length() { return classes.size; },
  };

  n.getAttribute = (k) => {
    const key = String(k).toLowerCase();
    return Object.prototype.hasOwnProperty.call(n._attrs, key) ? n._attrs[key] : null;
  };
  n.setAttribute = (k, v) => {
    const key = String(k).toLowerCase();
    n._attrs[key] = String(v);
    if (key === 'class') n.className = String(v);
    if (key === 'id') n.id = String(v);
  };
  n.removeAttribute = (k) => { delete n._attrs[String(k).toLowerCase()]; };

  n.appendChild = (c) => {
    if (typeof c === 'string') { n._text += c; return n; }
    if (c.nodeType === 11) { // fragment
      c.children.slice().forEach((child) => n.appendChild(child));
      return n;
    }
    n.children.push(c);
    c.parentElement = n;
    return c;
  };
  n.append = (...kids) => kids.forEach((k) => n.appendChild(k));
  n.insertBefore = (c, ref) => {
    const prev = n.children.indexOf(c);
    if (prev >= 0) n.children.splice(prev, 1);
    if (ref == null) {
      n.children.push(c);
      c.parentElement = n;
      return c;
    }
    const idx = n.children.indexOf(ref);
    n.children.splice(idx < 0 ? n.children.length : idx, 0, c);
    c.parentElement = n;
    return c;
  };
  n.removeChild = (c) => {
    const i = n.children.indexOf(c);
    if (i >= 0) n.children.splice(i, 1);
    return c;
  };
  n.contains = (x) => {
    let p = x;
    while (p) { if (p === n) return true; p = p.parentElement || null; }
    return false;
  };
  n.closest = (sel) => {
    let p = n;
    while (p && p.nodeType === 1) {
      if (matches(p, sel)) return p;
      p = p.parentElement || null;
    }
    return null;
  };
  n.querySelectorAll = (sel) => queryAll(n, sel);
  n.querySelector = (sel) => queryAll(n, sel)[0] || null;

  Object.defineProperty(n, 'textContent', {
    get() { return n._text + n.children.map((c) => c.textContent).join(''); },
    set(v) { n._text = String(v); n.children = []; },
  });
  Object.defineProperty(n, 'nextSibling', {
    get() {
      const p = n.parentElement;
      if (!p) return null;
      const i = p.children.indexOf(n);
      return i < 0 ? null : (p.children[i + 1] || null);
    },
  });
  Object.defineProperty(n, 'parentNode', { get() { return n.parentElement; } });
  Object.defineProperty(n, 'offsetTop', { get() { return n._rect ? n._rect.top : 0; } });
  Object.defineProperty(n, 'offsetLeft', { get() { return n._rect ? n._rect.left : 0; } });
  n.getBoundingClientRect = () => n._rect || { left: 0, top: 0, width: 0, height: 0 };
  n.addEventListener = (type, fn) => { (n._handlers[type] = n._handlers[type] || []).push(fn); };
  n.removeEventListener = () => {};
  Object.defineProperty(n, 'innerHTML', {
    get() { return ''; },
    set(html) { n._text = ''; n.children = []; parseHTML(String(html), n); },
  });
  return n;
}

function makeFragment() {
  const frag = makeNode('template');
  frag.nodeType = 11;
  return frag;
}

// 只支持本扩展会用到的选择器形态
function matches(el, selector) {
  if (!el || el.nodeType !== 1) return false;
  return String(selector).split(',').some((raw) => {
    const sel = raw.trim();
    if (!sel) return false;
    let rest = sel;
    let tag = null;
    let id = null;
    const classes = [];
    const attrs = [];

    const tagMatch = /^([a-zA-Z][\w-]*)/.exec(rest);
    if (tagMatch) { tag = tagMatch[1].toUpperCase(); rest = rest.slice(tagMatch[0].length); }

    const re = /#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:\s*\*\s*=\s*"([^"]*)")?\]/g;
    let m;
    while ((m = re.exec(rest))) {
      if (m[1]) id = m[1];
      else if (m[2]) classes.push(m[2]);
      else if (m[3]) attrs.push({ name: m[3], contains: m[4] });
    }

    if (tag && el.tagName !== tag) return false;
    if (id && el.id !== id) return false;
    for (const c of classes) if (!el._classes.has(c)) return false;
    for (const a of attrs) {
      const v = el.getAttribute(a.name);
      if (v == null) return false;
      if (a.contains != null && !String(v).includes(a.contains)) return false;
    }
    return true;
  });
}

function queryAll(root, selector) {
  const out = [];
  const walk = (node) => {
    for (const child of node.children) {
      if (matches(child, selector)) out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

function parseHTML(html, dest) {
  const re = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[^>]*?)?)(\/?)>|([^<]+)/g;
  const stack = [dest];
  let m;
  while ((m = re.exec(html))) {
    if (m[5] != null) {
      const text = m[5].trim();
      if (text) stack[stack.length - 1].appendChild(text);
      continue;
    }
    if (m[1] === '/') { if (stack.length > 1) stack.pop(); continue; }
    const el = makeNode(m[2]);
    parseAttrs(m[3] || '', el);
    stack[stack.length - 1].appendChild(el);
    if (m[4] !== '/' && !/^(input|img|br|hr|meta|link)$/i.test(m[2])) stack.push(el);
  }
}

function parseAttrs(str, el) {
  const re = /([\w-]+)(?:\s*=\s*"([^"]*)")?/g;
  let m;
  while ((m = re.exec(str))) {
    const key = m[1].toLowerCase();
    const value = m[2] == null ? '' : m[2];
    if (key === 'class') el.className = value;
    else if (key === 'id') el.id = value;
    else el.setAttribute(key, value);
  }
}

function createDocument() {
  const html = makeNode('html');
  const head = makeNode('head');
  const body = makeNode('body');
  html.appendChild(head);
  html.appendChild(body);

  const doc = {
    documentElement: html,
    head,
    body,
    readyState: 'complete',
    hidden: false,
    _handlers: {},
    _hitNodes: [],
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeFragment(),
    getElementById: (id) => queryAll(html, `#${id}`)[0] || null,
    getElementsByClassName: (cls) => queryAll(html, `.${cls}`),
    querySelector: (sel) => queryAll(html, sel)[0] || null,
    querySelectorAll: (sel) => queryAll(html, sel),
    addEventListener(type, fn) { (doc._handlers[type] = doc._handlers[type] || []).push(fn); },
    removeEventListener() {},
    elementFromPoint(x, y) {
      for (let i = doc._hitNodes.length - 1; i >= 0; i--) {
        const n = doc._hitNodes[i];
        const r = n._rect;
        if (!r) continue;
        if (x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height) return n;
      }
      return body;
    },
  };
  return doc;
}

// ================================================================ 沙箱
function makeSandbox(doc, store, location) {
  const sandbox = {};
  const ctx = vm.createContext(sandbox);
  vm.runInContext('globalThis.window = globalThis;', ctx);

  const timers = new Set();
  const wrapSetTimeout = (fn, ms) => {
    const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
    timers.add(id);
    return id;
  };

  ctx.document = doc;
  ctx.location = location;
  ctx.console = console;
  ctx.setTimeout = wrapSetTimeout;
  ctx.clearTimeout = (id) => { timers.delete(id); clearTimeout(id); };
  ctx.setInterval = () => 0;
  ctx.clearInterval = () => {};
  ctx.requestAnimationFrame = (fn) => wrapSetTimeout(fn, 0);
  ctx.cancelAnimationFrame = () => {};
  ctx.confirm = () => true;
  ctx.alert = () => {};
  ctx.addEventListener = () => {};
  ctx.removeEventListener = () => {};
  ctx.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  ctx.fetch = () => Promise.reject(new Error('测试里没有配置 fetch'));
  ctx.MutationObserver = class {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };
  ctx.chrome = {
    storage: {
      local: {
        get(keys, cb) {
          setTimeout(() => {
            const out = {};
            const list = keys === null ? Object.keys(store) : keys;
            list.forEach((k) => {
              if (Object.prototype.hasOwnProperty.call(store, k)) out[k] = store[k];
            });
            cb(out);
          }, 0);
        },
        set(obj, cb) {
          setTimeout(() => {
            Object.assign(store, JSON.parse(JSON.stringify(obj)));
            if (cb) cb();
          }, 0);
        },
      },
    },
  };
  return { ctx, timers };
}

function loadScripts(ctx) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'core.js'), 'utf8'), ctx, { filename: 'core.js' });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8'), ctx, { filename: 'content.js' });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dispatch(doc, type, target, extra) {
  const ev = Object.assign({
    type,
    target,
    button: 0,
    pointerId: 1,
    clientX: 0,
    clientY: 0,
    key: undefined,
    preventDefault() {},
    stopPropagation() {},
  }, extra || {});
  (doc._handlers[type] || []).forEach((fn) => fn(ev));
}

// 直接触发挂在某个元素上的监听（例如列表窗口内部的点击/拖拽）
function dispatchOn(el, type, target, extra) {
  const ev = Object.assign({
    type,
    target,
    button: 0,
    pointerId: 1,
    clientX: 0,
    clientY: 0,
    preventDefault() {},
    stopPropagation() {},
  }, extra || {});
  (el._handlers[type] || []).forEach((fn) => fn(ev));
}

const names = (nodes) => nodes.map((n) => n.textContent.trim());

// ================================================================ 页面构造
// 动态页「正在直播」：div 卡片，卡片里只有昵称节点，没有任何直播间链接
function buildDynamicLiveModule(doc) {
  const module = makeNode('div');
  module.className = 'bili-dyn-live-users';
  const header = makeNode('div');
  header.className = 'bili-dyn-live-users__header';
  header.textContent = '正在直播';
  const body = makeNode('div');
  body.className = 'bili-dyn-live-users__body';
  const container = makeNode('div');
  container.className = 'bili-dyn-live-users__container';

  const cards = ['主播甲', '主播乙', '主播丙'].map((name, i) => {
    const wrap = makeNode('div');
    wrap.className = 'bili-dyn-live-users__item-container';
    const item = makeNode('div');
    item.className = 'bili-dyn-live-users__item';
    const uname = makeNode('span');
    uname.className = 'bili-dyn-live-users__item__uname';
    uname.textContent = name;
    item.appendChild(uname);
    wrap.appendChild(item);
    wrap._rect = { left: i * 120, top: 0, width: 120, height: 100 };
    doc._hitNodes.push(wrap);
    container.appendChild(wrap);
    return wrap;
  });

  body.appendChild(container);
  module.appendChild(header);
  module.appendChild(body);
  doc.body.appendChild(module);
  return { module, container, cards };
}

// 关注页九宫格：格子是 div，只有昵称，没有直播间链接
function buildFollowGrid(doc, namesList) {
  const grid = makeNode('div');
  grid.id = 'follow-grid';
  grid.className = 'follow-grid';

  const cells = namesList.map((name, i) => {
    const cell = makeNode('div');
    cell.className = 'cell';
    const uname = makeNode('span');
    uname.className = 'user-name';
    uname.textContent = name;
    cell.appendChild(uname);
    cell._rect = { left: (i % 3) * 130, top: Math.floor(i / 3) * 130, width: 130, height: 130 };
    doc._hitNodes.push(cell);
    grid.appendChild(cell);
    return cell;
  });

  doc.body.appendChild(grid);
  return { grid, cells };
}

// ================================================================ 用例
let failures = 0;
const queued = [];
function test(name, fn) { queued.push({ name, fn }); }

(async () => {
  console.log('content.js 集成测试');

  // ---------- A：动态页（div 卡片，无直播间链接）
  const docA = createDocument();
  const pageA = buildDynamicLiveModule(docA);
  const storeA = { 'lpLiveSort.order.shared': [{ n: '主播乙', r: null }] };
  const { ctx: ctxA } = makeSandbox(docA, storeA, { host: 't.bilibili.com', pathname: '/', hash: '', search: '' });
  loadScripts(ctxA);
  await sleep(150);

  test('动态页：div 卡片（0 个直播间链接）也能识别到「正在直播」区域', () => {
    const diag = ctxA.window.__lpLiveSort.diagnose();
    assert.strictEqual(diag.anchors, 0, '这套结构里本来就没有直播链接');
    assert.strictEqual(diag.lists.length, 1);
    assert.strictEqual(diag.lists[0].source, 'profile');
    assert.strictEqual(diag.lists[0].cards, 3);
    assert.strictEqual(diag.orderKey, 'lpLiveSort.order.shared');
    assert.strictEqual(docA.getElementById('lp-ls-grid'), null, '动态页不应该接管网格');
  });

  test('动态页：按共用顺序把「主播乙」排到最前', () => {
    assert.deepStrictEqual(names(pageA.container.children), ['主播乙', '主播甲', '主播丙']);
  });

  test('面板如实显示识别结果', () => {
    assert.strictEqual(docA.getElementById('lp-ls-regions').textContent, '正在直播 3 张');
    assert.strictEqual(docA.getElementById('lp-ls-stat').textContent, '1 个区域 · 3 张');
  });

  test('进入编辑模式后出现序号徽标', async () => {
    ctxA.window.__lpLiveSort.edit(true);
    await sleep(40);
    const badges = docA.querySelectorAll('.lp-ls-badge');
    assert.strictEqual(badges.length, 3);
  });

  test('拖动 div 卡片：DOM 顺序与新顺序都落库（共用 key）', async () => {
    // 当前 [乙,甲,丙]；把「甲」(rect 120..240) 拖到「丙」(rect 240..360) 右半边
    dispatch(docA, 'pointerdown', pageA.cards[0], { clientX: 180, clientY: 50 });
    dispatch(docA, 'pointermove', pageA.cards[0], { clientX: 340, clientY: 50 });
    dispatch(docA, 'pointerup', pageA.cards[0], { clientX: 340, clientY: 50 });
    await sleep(40);

    assert.deepStrictEqual(names(pageA.container.children), ['主播乙', '主播丙', '主播甲']);
    const saved = storeA['lpLiveSort.order.shared'].map((e) => e.n);
    assert.deepStrictEqual(saved, ['主播乙', '主播丙', '主播甲']);
  });

  test('排序列表：把当前页面所有直播间汇成一条竖列表', async () => {
    const opened = ctxA.window.__lpLiveSort.list(true);
    await sleep(40);
    assert.strictEqual(opened, true);
    const rows = docA.querySelectorAll('.lp-ls-row');
    assert.deepStrictEqual(
      rows.map((r) => r.querySelector('.lp-ls-row-name').textContent),
      ['主播乙', '主播丙', '主播甲'],
    );
  });

  test('排序列表：点选一行按 ↓ 就能改顺序，页面同步', async () => {
    const body = docA.getElementById('lp-ls-list-body');
    const rows = Array.from(body.children);
    dispatchOn(body, 'click', rows[0]);
    dispatch(docA, 'keydown', body, { key: 'ArrowDown' });
    await sleep(40);
    assert.deepStrictEqual(names(pageA.container.children), ['主播丙', '主播乙', '主播甲']);
    assert.deepStrictEqual(
      storeA['lpLiveSort.order.shared'].map((e) => e.n),
      ['主播丙', '主播乙', '主播甲'],
    );
  });

  test('排序列表：拖动行也能改顺序', async () => {
    const body = docA.getElementById('lp-ls-list-body');
    const rows = Array.from(body.children);
    rows.forEach((r, i) => { r._rect = { left: 0, top: i * 30, width: 280, height: 28 }; });
    dispatchOn(body, 'pointerdown', rows[0], { clientY: 10 });
    dispatch(docA, 'pointermove', rows[1], { clientY: 52 });
    dispatch(docA, 'pointerup', rows[1], { clientY: 52 });
    await sleep(40);
    assert.deepStrictEqual(names(pageA.container.children), ['主播乙', '主播丙', '主播甲']);
  });

  // ---------- C：关注页九宫格（无链接、无已知类名 → 标记区域）
  const docC = createDocument();
  const pageC = buildFollowGrid(docC, ['主播甲', '主播乙', '主播丙']);
  const storeC = {};
  const { ctx: ctxC } = makeSandbox(docC, storeC, {
    host: 'link.bilibili.com',
    pathname: '/p/center/index',
    hash: '#/user-center/follow/1',
    search: '',
  });
  loadScripts(ctxC);
  await sleep(150);

  test('关注页：九宫格无链接时先识别不到（需要标记一次）', () => {
    const diag = ctxC.window.__lpLiveSort.diagnose();
    assert.strictEqual(diag.lists.length, 0);
    assert.strictEqual(diag.anchors, 0);
  });

  test('标记区域：点一下格子，自动记住容器与卡片类名，并直接进入拖动模式', async () => {
    ctxC.window.__lpLiveSort.learn();
    dispatch(docC, 'click', pageC.cells[1], { clientX: 150, clientY: 60 });
    await sleep(60);

    const diag = ctxC.window.__lpLiveSort.diagnose();
    assert.strictEqual(diag.lists.length, 1);
    assert.strictEqual(diag.lists[0].source, 'learned');
    assert.strictEqual(diag.lists[0].cards, 3);
    assert.strictEqual(diag.editMode, true, '标记完应自动进入拖动模式');

    const savedRegion = storeC['lpLiveSort.learned']['link.bilibili.com'][0];
    assert.strictEqual(savedRegion.sel, 'div#follow-grid');
    assert.strictEqual(savedRegion.cardClass, 'cell');
  });

  test('关注页拖动后写入共用顺序（与动态页同一份）', async () => {
    // 当前 [甲,乙,丙]；把「甲」(rect 0..130) 拖到「乙」右半边
    dispatch(docC, 'pointerdown', pageC.cells[0], { clientX: 60, clientY: 60 });
    dispatch(docC, 'pointermove', pageC.cells[0], { clientX: 200, clientY: 60 });
    dispatch(docC, 'pointerup', pageC.cells[0], { clientX: 200, clientY: 60 });
    await sleep(50);

    assert.deepStrictEqual(names(pageC.grid.children), ['主播乙', '主播甲', '主播丙']);
    assert.deepStrictEqual(
      storeC['lpLiveSort.order.shared'].map((e) => e.n),
      ['主播乙', '主播甲', '主播丙'],
    );
  });

  // ---------- D：第二页加载时直接用共用顺序（模拟"两个页面同步"）
  const docD = createDocument();
  const pageD = buildDynamicLiveModule(docD);
  const storeD = {
    'lpLiveSort.order.shared': [
      { n: '主播丙', r: null },
      { n: '主播甲', r: null },
      { n: '主播乙', r: null },
    ],
  };
  const { ctx: ctxD } = makeSandbox(docD, storeD, { host: 't.bilibili.com', pathname: '/', hash: '', search: '' });
  loadScripts(ctxD);
  await sleep(150);

  test('第二个页面（动态页）按共用顺序重排，实现同步', () => {
    assert.deepStrictEqual(names(pageD.container.children), ['主播丙', '主播甲', '主播乙']);
  });

  // ---------- E：第一版字符串顺序自动迁移
  const docE = createDocument();
  buildDynamicLiveModule(docE);
  const storeE = {
    'lpLiveSort.order.t.bilibili.com/': ['n主播丙', 'n主播甲'],
  };
  const { ctx: ctxE } = makeSandbox(docE, storeE, { host: 't.bilibili.com', pathname: '/', hash: '', search: '' });
  loadScripts(ctxE);
  await sleep(150);

  test('旧版按页面存字符串顺序：自动迁移成共用顺序', () => {
    const shared = storeE['lpLiveSort.order.shared'];
    assert.ok(Array.isArray(shared) && shared.length === 2, '应写入共用 key');
    assert.deepStrictEqual(shared.map((e) => e.n), ['主播丙', '主播甲']);
    assert.strictEqual(ctxE.window.__lpLiveSort.diagnose().lists.length, 1);
  });

  // ---------- G：昵称→房间号 对照桥接（一边只有昵称、另一边只有房间号）
  const docG = createDocument();
  const pageG = buildDynamicLiveModule(docG);
  const storeG = {
    'lpLiveSort.names': { 主播甲: '101010' },
    'lpLiveSort.order.shared': [{ n: null, r: '101010' }],
  };
  const { ctx: ctxG } = makeSandbox(docG, storeG, { host: 't.bilibili.com', pathname: '/', hash: '', search: '' });
  loadScripts(ctxG);
  await sleep(150);

  test('对照表桥接：动态页只有昵称，也能对上另一页存的房间号顺序', () => {
    assert.deepStrictEqual(names(pageG.container.children), ['主播甲', '主播乙', '主播丙']);
  });

  // ---------- H：已排序但不在当前页的直播间，也要出现在列表里
  const docH = createDocument();
  buildDynamicLiveModule(docH);
  const storeH = { 'lpLiveSort.order.shared': [{ n: '主播丁', r: null }] };
  const { ctx: ctxH } = makeSandbox(docH, storeH, { host: 't.bilibili.com', pathname: '/', hash: '', search: '' });
  loadScripts(ctxH);
  await sleep(150);

  test('排序列表：不在当前页的已排序直播间也列出来并标注', async () => {
    ctxH.window.__lpLiveSort.list(true);
    await sleep(40);
    const rows = docH.querySelectorAll('.lp-ls-row');
    assert.strictEqual(rows.length, 4);
    assert.strictEqual(rows[0].querySelector('.lp-ls-row-name').textContent, '主播丁');
    assert.ok(rows[0].querySelector('.lp-ls-row-tag'), '应标注「不在当前页」');
  });

  // ---------- I：拉取全量关注（分页） + 黑名单
  const docI = createDocument();
  const pageI = buildDynamicLiveModule(docI);
  const storeI = {};
  const { ctx: ctxI } = makeSandbox(docI, storeI, {
    host: 'link.bilibili.com',
    pathname: '/p/center/index',
    hash: '#/user-center/follow/1',
    search: '',
  });
  ctxI.fetch = (url) => {
    const m = /[?&]page=(\d+)/.exec(String(url));
    const page = m ? Number(m[1]) : 1;
    const data = page === 1
      ? {
        totalPage: 2,
        list: [
          { roomid: 101, uname: '主播甲', live_status: 1 },
          { roomid: 102, uname: '主播乙', live_status: 0 },
        ],
      }
      : {
        totalPage: 2,
        list: [
          { roomid: 103, uname: '主播丙', live_status: 1 },
          { roomid: 104, uname: '主播丁', live_status: 0 },
        ],
      };
    return Promise.resolve({ json: () => Promise.resolve({ code: 0, data }) });
  };
  loadScripts(ctxI);
  await sleep(200);

  test('拉取关注：分页拉全量（含未开播）并写入列表与对照表', async () => {
    const n = await ctxI.window.__lpLiveSort.fetch();
    await sleep(120);
    assert.strictEqual(n, 4);
    const diag = ctxI.window.__lpLiveSort.diagnose();
    assert.strictEqual(diag.favsCount, 4);
    ctxI.window.__lpLiveSort.list(true);
    await sleep(40);
    assert.strictEqual(docI.querySelectorAll('.lp-ls-row').length, 4);
    assert.strictEqual(storeI['lpLiveSort.favs'].list.length, 4);
    assert.strictEqual(storeI['lpLiveSort.names']['主播丁'], '104');
  });

  test('黑名单：点 ✕ 后页面卡片隐藏、列表移除、写入本地', async () => {
    const body = docI.getElementById('lp-ls-list-body');
    const target = Array.from(body.children)
      .find((r) => r.querySelector('.lp-ls-row-name').textContent === '主播乙');
    const act = target.querySelector('.lp-ls-row-act');
    dispatchOn(act, 'click', act);
    await sleep(80);

    assert.strictEqual(pageI.cards[1].style.display, 'none');
    const diag = ctxI.window.__lpLiveSort.diagnose();
    assert.strictEqual(diag.blockedCount, 1);
    assert.strictEqual(docI.querySelectorAll('.lp-ls-row').length, 3);
    assert.strictEqual(storeI['lpLiveSort.blocked'].list.length, 1);
  });

  test('黑名单：查看已隐藏并恢复', async () => {
    const toggle = docI.getElementById('lp-ls-blocked-toggle');
    dispatchOn(toggle, 'click', toggle);
    await sleep(40);
    const rows = docI.querySelectorAll('.lp-ls-row');
    assert.strictEqual(rows.length, 4);
    const blockedRow = rows.find((r) => r.classList.contains('lp-ls-row-blocked'));
    assert.ok(blockedRow, '应出现已隐藏行');

    const restoreBtn = blockedRow.querySelector('.lp-ls-row-act');
    dispatchOn(restoreBtn, 'click', restoreBtn);
    await sleep(80);
    assert.notStrictEqual(pageI.cards[1].style.display, 'none');
    assert.strictEqual(ctxI.window.__lpLiveSort.diagnose().blockedCount, 0);
  });

  // ---------- J：同一房间的多条记录合并（昵称不同也能合并）+ 黑名单去重
  const docJ = createDocument();
  const pageJ = buildDynamicLiveModule(docJ); // 页面：甲 / 乙 / 丙（只有昵称）
  const storeJ = {
    'lpLiveSort.favs': {
      ts: 1,
      list: [
        { n: '主播甲', r: '101', live: true },
        { n: '主播乙', r: '102', live: false },
      ],
    },
    'lpLiveSort.order.shared': [{ n: '别名甲', r: '101' }],
    'lpLiveSort.blocked': { list: [{ n: '主播乙', r: null }, { n: '主播乙', r: '102' }] },
  };
  const { ctx: ctxJ } = makeSandbox(docJ, storeJ, { host: 't.bilibili.com', pathname: '/', hash: '', search: '' });
  loadScripts(ctxJ);
  await sleep(200);

  test('列表去重：同一房间不同昵称只显示一行，已隐藏项仍保留', async () => {
    ctxJ.window.__lpLiveSort.list(true);
    await sleep(40);
    const rows = docJ.querySelectorAll('.lp-ls-row');
    const rowNames = rows.map((r) => r.querySelector('.lp-ls-row-name').textContent);

    assert.deepStrictEqual(rowNames.sort(), ['主播丙', '主播甲'].sort());
    assert.ok(!rowNames.includes('别名甲'), '旧记录里的别名不应单独成行');

    const diag = ctxJ.window.__lpLiveSort.diagnose();
    assert.strictEqual(diag.blockedCount, 1, '黑名单里的重复条目应合并成 1 条');
    assert.strictEqual(pageJ.cards[1].style.display, 'none');
  });

  // ---------- K：接管九宫格（保留直播中/未开播两段 + 隐藏补位）
  const docK = createDocument();
  const pageK = buildFollowGrid(docK, ['主播1', '主播2', '主播3']);
  const favsK = Array.from({ length: 12 }, (_, i) => ({
    n: `主播${i + 1}`,
    r: String(1000 + i + 1),
    live: i % 2 === 0,
  }));
  const storeK = {
    'lpLiveSort.config': { takeover: true, takeoverChosen: true },
    'lpLiveSort.favs': { ts: 1, list: favsK },
    'lpLiveSort.learned': { 'link.bilibili.com': [{ sel: 'div#follow-grid', cardClass: 'cell' }] },
  };
  const { ctx: ctxK } = makeSandbox(docK, storeK, {
    host: 'link.bilibili.com',
    pathname: '/p/center/index',
    hash: '#/user-center/follow/1',
    search: '',
  });
  loadScripts(ctxK);
  await sleep(220);

  test('接管九宫格：一条九宫格，直播中在前、未开播在后，铺满 9 格', () => {
    assert.strictEqual(pageK.grid.style.display, 'none');
    assert.ok(docK.getElementById('lp-ls-grid'), '应插入自渲染网格');
    assert.strictEqual(docK.querySelectorAll('.lp-ls-gsection').length, 0, '不再拆成两个分段');

    const cards = docK.querySelectorAll('.lp-ls-gcard');
    assert.strictEqual(cards.length, 9, '一页固定填满 9 格');

    const liveFlags = cards.map((c) => c.classList.contains('lp-ls-gcard-live'));
    assert.deepStrictEqual(liveFlags.slice(0, 6), [true, true, true, true, true, true], '前 6 格是直播中');
    assert.deepStrictEqual(liveFlags.slice(6), [false, false, false], '后面补未开播');

    const pagerTexts = docK.querySelectorAll('.lp-ls-page-btn').map((b) => b.textContent);
    assert.ok(pagerTexts.includes('2'), '底部分页应有第 2 页');
  });

  test('接管九宫格：隐藏后剩余卡片自动补位，仍填满 9 格', async () => {
    const cards = docK.querySelectorAll('.lp-ls-gcard');
    const first = cards[0];
    const firstName = first.querySelector('.lp-ls-gname-text').textContent;
    const hideBtn = first.querySelector('.lp-ls-gblock');
    dispatchOn(hideBtn, 'click', hideBtn);
    await sleep(80);

    assert.strictEqual(ctxK.window.__lpLiveSort.diagnose().blockedCount, 1);
    const after = docK.querySelectorAll('.lp-ls-gcard');
    assert.strictEqual(after.length, 9, '隐藏一个后由后面的卡片补位');
    assert.notStrictEqual(after[0].querySelector('.lp-ls-gname-text').textContent, firstName);
  });

  // ---------- L：接管九宫格（分页 + 原生分页条隐藏/恢复）
  const docL = createDocument();
  const pageL = buildFollowGrid(docL, ['主播1', '主播2', '主播3']);
  const nativePager = makeNode('div');
  nativePager.className = 'native-pager';
  nativePager.textContent = '1 2 3 下一页 跳至';
  docL.body.appendChild(nativePager);
  const favsL = Array.from({ length: 12 }, (_, i) => ({
    n: `主播${i + 1}`,
    r: String(2000 + i + 1),
    live: true,
  }));
  const storeL = {
    'lpLiveSort.config': { takeover: true, takeoverChosen: true },
    'lpLiveSort.favs': { ts: 1, list: favsL },
    'lpLiveSort.learned': { 'link.bilibili.com': [{ sel: 'div#follow-grid', cardClass: 'cell' }] },
  };
  const { ctx: ctxL } = makeSandbox(docL, storeL, {
    host: 'link.bilibili.com',
    pathname: '/p/center/index',
    hash: '#/user-center/follow/1',
    search: '',
  });
  loadScripts(ctxL);
  await sleep(220);

  test('接管九宫格：9 个/页，底部是 B 站风格数字分页', () => {
    assert.strictEqual(docL.querySelectorAll('.lp-ls-gcard').length, 9);
    const pageBtns = docL.querySelectorAll('.lp-ls-page-btn').map((b) => b.textContent);
    assert.deepStrictEqual(pageBtns.slice(0, 3), ['上一页', '1', '2']);
    assert.ok(pageBtns.includes('下一页'));
    assert.ok(docL.querySelector('.lp-ls-page-jump'), '应有「跳至」输入框');
    assert.strictEqual(nativePager.style.display, 'none', 'B 站自带的页码条应被隐藏');
  });

  test('接管九宫格：下一页显示剩余 3 个', async () => {
    const next = docL.querySelectorAll('.lp-ls-page-btn').find((b) => b.textContent === '下一页');
    dispatchOn(next, 'click', next);
    await sleep(40);
    assert.strictEqual(docL.querySelectorAll('.lp-ls-gcard').length, 3);
    const active = docL.querySelector('.lp-ls-page-btn.is-active');
    assert.strictEqual(active.textContent, '2');
  });

  test('关闭接管：自渲染网格移除，B 站原生网格和分页条恢复', () => {
    const result = ctxL.window.__lpLiveSort.takeover(false);
    assert.strictEqual(result, false);
    assert.strictEqual(docL.getElementById('lp-ls-grid'), null);
    assert.notStrictEqual(pageL.grid.style.display, 'none');
    assert.notStrictEqual(nativePager.style.display, 'none');
  });

  // ---------- M：原生模式（Vue 数据级重排，UI 一点不动）
  const docM = createDocument();
  const pageM = buildFollowGrid(docM, ['主播1', '主播2', '主播3']);
  const itemsM = Array.from({ length: 12 }, (_, i) => ({
    roomid: 5000 + i + 1,
    uname: `主播${i + 1}`,
    live_status: i % 2 === 0 ? 1 : 0,
  }));
  const appEl = makeNode('div');
  appEl.id = 'live-center-app';
  appEl.__vue__ = { $data: { followList: itemsM }, $children: [] };
  docM.body.appendChild(appEl);

  const favsM = itemsM.map((it) => ({ n: it.uname, r: String(it.roomid), live: it.live_status === 1 }));
  const storeM = {
    'lpLiveSort.favs': { ts: 1, list: favsM },
    'lpLiveSort.learned': { 'link.bilibili.com': [{ sel: 'div#follow-grid', cardClass: 'cell' }] },
    'lpLiveSort.order.shared': [{ n: '主播9', r: '5009' }],
  };
  const { ctx: ctxM } = makeSandbox(docM, storeM, {
    host: 'link.bilibili.com',
    pathname: '/p/center/index',
    hash: '#/user-center/follow/1',
    search: '',
  });
  loadScripts(ctxM);
  await sleep(220);

  test('原生模式：直接重排 Vue 组件里的关注数组，不动 DOM', () => {
    const namesNow = itemsM.map((it) => it.uname);
    assert.deepStrictEqual(namesNow.slice(0, 3), ['主播9', '主播1', '主播3'], '指定顺序的排前面，其余直播中在后、未开播最后');
    assert.strictEqual(docM.getElementById('lp-ls-grid'), null, '原生模式不接管 DOM');
    assert.strictEqual(ctxM.window.__lpLiveSort.diagnose().lists.length >= 1, true);
  });

  test('原生模式：永不显示会从原生数组移除，恢复时加回', async () => {
    ctxM.window.__lpLiveSort.block('主播2');
    await sleep(80);
    assert.strictEqual(itemsM.length, 11);
    assert.ok(!itemsM.some((it) => it.uname === '主播2'));

    ctxM.window.__lpLiveSort.unblock('主播2');
    await sleep(80);
    assert.strictEqual(itemsM.length, 12);
    assert.ok(itemsM.some((it) => it.uname === '主播2'));
  });

  // ---------- N：接管视图用页面实时状态，而不是「拉取关注」时的快照
  const docN = createDocument();
  buildFollowGrid(docN, ['主播1', '主播2', '主播3']);
  const itemsN = [
    { roomid: 7001, uname: '主播1', live_status: 0 },
    { roomid: 7002, uname: '主播2', live_status: 1 },
    { roomid: 7003, uname: '主播3', live_status: 0 },
  ];
  const appN = makeNode('div');
  appN.id = 'live-center-app';
  appN.__vue__ = { $data: { followList: itemsN }, $children: [] };
  docN.body.appendChild(appN);

  const storeN = {
    'lpLiveSort.config': { takeover: true, takeoverChosen: true },
    'lpLiveSort.favs': {
      ts: 1,
      list: itemsN.map((it) => ({ n: it.uname, r: String(it.roomid), live: true })),
    },
    'lpLiveSort.learned': { 'link.bilibili.com': [{ sel: 'div#follow-grid', cardClass: 'cell' }] },
  };
  const { ctx: ctxN } = makeSandbox(docN, storeN, {
    host: 'link.bilibili.com',
    pathname: '/p/center/index',
    hash: '#/user-center/follow/1',
    search: '',
  });
  loadScripts(ctxN);
  await sleep(220);

  test('接管视图：徽标取自页面实时状态，而不是拉取时的快照', () => {
    const cards = docN.querySelectorAll('.lp-ls-gcard');
    const byName = {};
    cards.forEach((c) => { byName[c.querySelector('.lp-ls-gname-text').textContent] = c; });
    assert.ok(byName['主播1'].querySelector('.lp-ls-gstate'), '主播1 实际未开播');
    assert.ok(byName['主播2'].querySelector('.lp-ls-glive'), '主播2 实际在直播');
    assert.ok(byName['主播3'].querySelector('.lp-ls-gstate'), '主播3 实际未开播');
  });

  test('接管视图：页面状态变化后跟着刷新', async () => {
    itemsN[0].live_status = 1; // 主播1 开播
    itemsN[1].live_status = 0; // 主播2 下播
    ctxN.window.__lpLiveSort.run();
    await sleep(80);

    const cards = docN.querySelectorAll('.lp-ls-gcard');
    const byName = {};
    cards.forEach((c) => { byName[c.querySelector('.lp-ls-gname-text').textContent] = c; });
    assert.ok(byName['主播1'].querySelector('.lp-ls-glive'), '主播1 应变成直播中');
    assert.ok(byName['主播2'].querySelector('.lp-ls-gstate'), '主播2 应变成未开播');
  });

  // ---------- O：旧配置里默认开着自绘 → 一次性迁回原生模式
  const docO = createDocument();
  buildFollowGrid(docO, ['主播1', '主播2', '主播3']);
  const itemsO = [
    { roomid: 8001, uname: '主播1', live_status: 1 },
    { roomid: 8002, uname: '主播2', live_status: 0 },
  ];
  const appO = makeNode('div');
  appO.id = 'live-center-app';
  appO.__vue__ = { $data: { followList: itemsO }, $children: [] };
  docO.body.appendChild(appO);

  const storeO = {
    'lpLiveSort.config': { takeover: true }, // 旧版本自动写入的，没有 takeoverChosen
    'lpLiveSort.favs': {
      ts: 1,
      list: itemsO.map((it) => ({ n: it.uname, r: String(it.roomid), live: true })),
    },
    'lpLiveSort.learned': { 'link.bilibili.com': [{ sel: 'div#follow-grid', cardClass: 'cell' }] },
  };
  const { ctx: ctxO } = makeSandbox(docO, storeO, {
    host: 'link.bilibili.com',
    pathname: '/p/center/index',
    hash: '#/user-center/follow/1',
    search: '',
  });
  loadScripts(ctxO);
  await sleep(220);

  test('旧配置的自绘开关会一次性迁回原生模式（不再自绘）', () => {
    assert.strictEqual(docO.getElementById('lp-ls-grid'), null, '不应再插入自绘网格');
    assert.strictEqual(ctxO.window.__lpLiveSort.diagnose().mode, 'native');
  });

  // ---------- P：自绘模式不依赖「拉取关注」，直接用页面组件数据（含实时状态）
  const docP = createDocument();
  buildFollowGrid(docP, ['主播1', '主播2', '主播3']);
  const itemsP = [
    { roomid: 9001, uname: '主播1', live_status: 1 },
    { roomid: 9002, uname: '主播2', live_status: 0 },
    { roomid: 9003, uname: '主播3', live_status: 1 },
    { roomid: 9004, uname: '主播4', live_status: 0 },
  ];
  const appP = makeNode('div');
  appP.id = 'live-center-app';
  appP.__vue__ = { $data: { followList: itemsP }, $children: [] };
  docP.body.appendChild(appP);

  const storeP = {
    'lpLiveSort.config': { takeover: true, takeoverChosen: true },
    'lpLiveSort.learned': { 'link.bilibili.com': [{ sel: 'div#follow-grid', cardClass: 'cell' }] },
    // 关键：不存 favs，模拟从没点过「拉取关注」
  };
  const { ctx: ctxP } = makeSandbox(docP, storeP, {
    host: 'link.bilibili.com',
    pathname: '/p/center/index',
    hash: '#/user-center/follow/1',
    search: '',
  });
  loadScripts(ctxP);
  await sleep(220);

  test('自绘模式：没拉取关注也能列出全部直播间，状态来自页面数据', () => {
    const cards = docP.querySelectorAll('.lp-ls-gcard');
    assert.strictEqual(cards.length, 4, '应以页面组件数据为准列出全部 4 个');
    const byName = {};
    cards.forEach((c) => { byName[c.querySelector('.lp-ls-gname-text').textContent] = c; });
    assert.ok(byName['主播1'].querySelector('.lp-ls-glive'));
    assert.ok(byName['主播2'].querySelector('.lp-ls-gstate'));
    assert.ok(byName['主播3'].querySelector('.lp-ls-glive'));
    assert.ok(byName['主播4'].querySelector('.lp-ls-gstate'));
  });

  test('自绘模式：页面状态变化即刷新，无需重新拉取', async () => {
    itemsP[1].live_status = 1; // 主播2 开播
    ctxP.window.__lpLiveSort.run();
    await sleep(80);
    const cards = docP.querySelectorAll('.lp-ls-gcard');
    const byName = {};
    cards.forEach((c) => { byName[c.querySelector('.lp-ls-gname-text').textContent] = c; });
    assert.ok(byName['主播2'].querySelector('.lp-ls-glive'), '主播2 应变成直播中');
  });

  // ---------- Q：「新卡片排到最前」开关的实际效果
  const docQ = createDocument();
  buildFollowGrid(docQ, ['主播1', '主播2', '主播3']);
  const itemsQ = Array.from({ length: 6 }, (_, i) => ({
    roomid: 9100 + i + 1,
    uname: `主播${i + 1}`,
    live_status: 1,
  }));
  const appQ = makeNode('div');
  appQ.id = 'live-center-app';
  appQ.__vue__ = { $data: { followList: itemsQ }, $children: [] };
  docQ.body.appendChild(appQ);

  const storeQ = {
    'lpLiveSort.learned': { 'link.bilibili.com': [{ sel: 'div#follow-grid', cardClass: 'cell' }] },
    'lpLiveSort.order.shared': [{ n: '主播5', r: '9105' }],
  };
  const { ctx: ctxQ } = makeSandbox(docQ, storeQ, {
    host: 'link.bilibili.com',
    pathname: '/p/center/index',
    hash: '#/user-center/follow/1',
    search: '',
  });
  loadScripts(ctxQ);
  await sleep(220);

  test('新卡片排到最前：默认已排序的在前面，开启后未排序的排到最前', async () => {
    ctxQ.window.__lpLiveSort.list(true);
    await sleep(40);
    const firstName = () => docQ.querySelectorAll('.lp-ls-row')[0]
      .querySelector('.lp-ls-row-name').textContent;

    assert.strictEqual(firstName(), '主播5', '默认：排过序的 主播5 在前');

    ctxQ.window.__lpLiveSort.unknownFirst(true);
    await sleep(60);
    assert.strictEqual(firstName(), '主播1', '开启后：没排过序的新卡片排到最前');
  });

  // ---------- R：有 uid 时按 uid 批量查状态（开播/下播都能纠正）
  const docR = createDocument();
  buildFollowGrid(docR, ['主播1', '主播2', '主播3']);
  const favsR = [
    { n: '主播1', r: '7101', uid: '101', live: true },
    { n: '主播2', r: '7102', uid: '102', live: false },
    { n: '主播3', r: '7103', uid: '103', live: true },
  ];
  const storeR = {
    'lpLiveSort.favs': { ts: 1, list: favsR },
    'lpLiveSort.learned': { 'link.bilibili.com': [{ sel: 'div#follow-grid', cardClass: 'cell' }] },
  };
  const { ctx: ctxR } = makeSandbox(docR, storeR, {
    host: 'link.bilibili.com',
    pathname: '/p/center/index',
    hash: '#/user-center/follow/1',
    search: '',
  });
  ctxR.fetch = (url) => {
    const u = String(url);
    if (u.includes('get_status_info_by_uids')) {
      return Promise.resolve({
        json: () => Promise.resolve({
          code: 0,
          data: {
            101: { uid: 101, roomid: 7101, live_status: 0 },
            102: { uid: 102, roomid: 7102, live_status: 1 },
            103: { uid: 103, roomid: 7103, live_status: 0 },
          },
        }),
      });
    }
    return Promise.resolve({ json: () => Promise.resolve({ code: 0, data: { rooms: [] } }) });
  };
  loadScripts(ctxR);
  await sleep(220);

  test('状态自动轮询：按 uid 批量查询，开播/下播都会纠正', async () => {
    await ctxR.window.__lpLiveSort.pollStatus(true);
    await sleep(80);

    const byName = {};
    (storeR['lpLiveSort.favs'].list || []).forEach((f) => { byName[f.n] = f.live; });
    assert.deepStrictEqual(byName, { 主播1: false, 主播2: true, 主播3: false });
    assert.strictEqual(ctxR.window.__lpLiveSort.diagnose().statusSource, 'api');
  });

  // ---------- R2：没有 uid 时只采信"在播"的正向结果，不因缺席翻成未开播
  const docR2 = createDocument();
  buildFollowGrid(docR2, ['主播1', '主播2', '主播3']);
  const favsR2 = [
    { n: '主播1', r: '7201', live: true },
    { n: '主播2', r: '7202', live: false },
    { n: '主播3', r: '7203', live: true },
  ];
  const storeR2 = {
    'lpLiveSort.favs': { ts: 1, list: favsR2 },
    'lpLiveSort.learned': { 'link.bilibili.com': [{ sel: 'div#follow-grid', cardClass: 'cell' }] },
  };
  const { ctx: ctxR2 } = makeSandbox(docR2, storeR2, {
    host: 'link.bilibili.com',
    pathname: '/p/center/index',
    hash: '#/user-center/follow/1',
    search: '',
  });
  ctxR2.fetch = (url) => {
    const u = String(url);
    if (u.includes('following')) {
      return Promise.resolve({
        json: () => Promise.resolve({ code: 0, data: { totalPage: 1, pageSize: 10, list: [] } }),
      });
    }
    return Promise.resolve({
      json: () => Promise.resolve({
        code: 0,
        data: { rooms: [{ roomid: 7202, uname: '主播2', live_status: 1 }], count: 1, not_living_num: 2 },
      }),
    });
  };
  loadScripts(ctxR2);
  await sleep(220);

  test('状态轮询（无 uid）：只把在播的标为直播中，空结果也不会把整页翻成未开播', async () => {
    await ctxR2.window.__lpLiveSort.pollStatus(true);
    await sleep(80);
    const byName = {};
    (storeR2['lpLiveSort.favs'].list || []).forEach((f) => { byName[f.n] = f.live; });
    assert.deepStrictEqual(byName, { 主播1: true, 主播2: true, 主播3: true });

    // 接口返回空列表：仍然不能翻转
    ctxR2.fetch = () => Promise.resolve({
      json: () => Promise.resolve({ code: 0, data: { rooms: [] } }),
    });
    await ctxR2.window.__lpLiveSort.pollStatus(true);
    await sleep(80);
    (storeR2['lpLiveSort.favs'].list || []).forEach((f) => {
      assert.strictEqual(f.live, true, `${f.n} 不应因空结果被翻成未开播`);
    });
  });

  // ---------- F：没有直播区域
  const docF = createDocument();
  const box = makeNode('div');
  box.className = 'nothing';
  docF.body.appendChild(box);
  const { ctx: ctxF } = makeSandbox(docF, {}, { host: 't.bilibili.com', pathname: '/', hash: '', search: '' });
  loadScripts(ctxF);
  await sleep(150);

  test('没有直播区域时不崩溃，面板给出未识别状态', () => {
    const diag = ctxF.window.__lpLiveSort.diagnose();
    assert.strictEqual(diag.lists.length, 0);
    assert.strictEqual(docF.getElementById('lp-ls-regions').textContent, '没找到直播区域');
    assert.strictEqual(docF.getElementById('lp-ls-stat').textContent, '未识别');
  });

  for (const c of queued) {
    try {
      await c.fn();
      console.log(`  ✓ ${c.name}`);
    } catch (e) {
      failures += 1;
      console.error(`  ✗ ${c.name}`);
      console.error(e && e.stack ? e.stack : e);
    }
  }

  console.log(failures ? `\n${failures} 个用例失败` : '\n集成测试全部通过');
  process.exit(failures ? 1 : 0);
})();
