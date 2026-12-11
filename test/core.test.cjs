/*!
 * core.js 单元测试（v2：主播双键身份 + 类名圈定卡片）
 * 运行：node test/core.test.cjs
 */
'use strict';

const assert = require('assert');
const core = require('../core.js');

// ---------------------------------------------------------------- 极简 DOM 桩
function h(tag, opts) {
  opts = opts || {};
  const attrs = Object.assign({}, opts.attrs || {});
  const node = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    parentElement: null,
    children: [],
    className: opts.class || '',
    dataset: Object.assign({}, opts.dataset || {}),
    _text: opts.text || '',
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    appendChild(child) {
      this.children.push(child);
      child.parentElement = this;
      return child;
    },
    insertBefore(child, ref) {
      if (ref == null) return this.appendChild(child);
      const prev = this.children.indexOf(child);
      if (prev >= 0) this.children.splice(prev, 1);
      const idx = this.children.indexOf(ref);
      this.children.splice(idx < 0 ? this.children.length : idx, 0, child);
      child.parentElement = this;
      return child;
    },
    contains(n) {
      let p = n;
      while (p) {
        if (p === this) return true;
        p = p.parentElement || null;
      }
      return false;
    },
    get textContent() {
      return [this._text].concat(this.children.map((c) => c.textContent)).join(' ').trim();
    },
    get nextSibling() {
      const parent = this.parentElement;
      if (!parent) return null;
      const i = parent.children.indexOf(this);
      return i < 0 ? null : parent.children[i + 1] || null;
    },
  };
  (opts.children || []).forEach((c) => node.appendChild(c));
  return node;
}

const stopAt = (node) => node.tagName === 'BODY' || node.tagName === 'HTML';

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures += 1;
    console.error(`  ✗ ${name}`);
    console.error(e && e.stack ? e.stack : e);
  }
}

console.log('core.js 单测');

// ---------------------------------------------------------------- 身份识别
test('动态页 div 卡片：靠 uname 类名取昵称，靠内层链接取房间号', () => {
  const card = h('div', { class: 'bili-dyn-live-users__item-container' });
  const item = h('div', { class: 'bili-dyn-live-users__item' });
  item.appendChild(h('span', { class: 'bili-dyn-live-users__item__uname', text: '主播甲' }));
  item.appendChild(h('a', { attrs: { href: '//live.bilibili.com/12345' } }));
  card.appendChild(item);

  const id = core.identityOf(card);
  assert.strictEqual(id.n, '主播甲');
  assert.strictEqual(id.r, '12345');
});

test('只有 div 没有链接：仍能拿到昵称，房间号为 null', () => {
  const card = h('div', { class: 'whatever-item' });
  card.appendChild(h('span', { class: 'user-name', text: '主播乙' }));
  const id = core.identityOf(card);
  assert.strictEqual(id.n, '主播乙');
  assert.strictEqual(id.r, null);
});

test('昵称取不到时退化用头像 alt', () => {
  const card = h('div');
  card.appendChild(h('img', { attrs: { alt: '主播丙' } }));
  assert.strictEqual(core.identityOf(card).n, '主播丙');
});

// ---------------------------------------------------------------- 卡片圈定
test('cardKids：requireRoom=true 会排除没有房间号的 div 卡片', () => {
  const list = h('div');
  const divCard = h('div', { class: 'card' });
  divCard.appendChild(h('span', { class: 'uname', text: 'A' }));
  const linkCard = h('a', { class: 'card', attrs: { href: '//live.bilibili.com/1001' } });
  list.appendChild(divCard);
  list.appendChild(linkCard);

  assert.deepStrictEqual(core.cardKids(list, { requireRoom: true }), [linkCard]);
  assert.deepStrictEqual(core.cardKids(list, { requireRoom: false }), [divCard, linkCard]);
});

test('cardKids：cardClass 只圈定指定类名', () => {
  const list = h('div');
  const a = h('div', { class: 'item-container' });
  const b = h('div', { class: 'item-container' });
  const other = h('a', { attrs: { href: '//live.bilibili.com/2002' } });
  a.appendChild(h('span', { class: 'uname', text: 'A' }));
  b.appendChild(h('span', { class: 'uname', text: 'B' }));
  [a, b, other].forEach((x) => list.appendChild(x));

  assert.deepStrictEqual(core.cardKids(list, { cardClass: 'item-container', requireRoom: false }), [a, b]);
});

test('levelFromAnchor：ul > li > a 结构容器是 ul', () => {
  const ul = h('ul');
  const li1 = h('li', { children: [h('a', { attrs: { href: '//live.bilibili.com/3001' } })] });
  const li2 = h('li', { children: [h('a', { attrs: { href: '//live.bilibili.com/3002' } })] });
  ul.appendChild(li1);
  ul.appendChild(li2);

  const lv = core.levelFromAnchor(li1.children[0], { stopAt, requireRoom: true });
  assert.strictEqual(lv.container, ul);
  assert.deepStrictEqual(lv.kids, [li1, li2]);
});

test('levelFromAnchor：单元格里两个同房间链接不会被当成列表', () => {
  const grid = h('div', { class: 'grid' });
  const cell1 = h('div', { class: 'cell' });
  cell1.appendChild(h('a', { attrs: { href: '//live.bilibili.com/4001' } }));
  cell1.appendChild(h('a', { attrs: { href: '//live.bilibili.com/4001' } }));
  const cell2 = h('div', { class: 'cell' });
  cell2.appendChild(h('a', { attrs: { href: '//live.bilibili.com/4002' } }));
  grid.appendChild(cell1);
  grid.appendChild(cell2);

  const lv = core.levelFromAnchor(cell1.children[0], { stopAt, requireRoom: true });
  assert.strictEqual(lv.container, grid);
  assert.deepStrictEqual(lv.kids, [cell1, cell2]);
});

// ---------------------------------------------------------------- 排序计算
test('planOrder：双键匹配——只有昵称的记录也能对上带房间号的卡片', () => {
  const order = [{ n: '主播甲', r: null }];
  const entries = [
    { el: 'a', id: { n: '主播乙', r: '9001' } },
    { el: 'b', id: { n: '主播甲', r: '9002' } },
  ];
  const out = core.planOrder(entries, order, false);
  assert.deepStrictEqual(out.map((x) => x.el), ['b', 'a']);
});

test('planOrder：房间号也能单独匹配（昵称两边不一致时）', () => {
  const order = [{ n: null, r: '9003' }];
  const entries = [
    { el: 'a', id: { n: '改了名的主播', r: '9003' } },
    { el: 'b', id: { n: '另一个', r: '9004' } },
  ];
  assert.deepStrictEqual(core.planOrder(entries, order, false).map((x) => x.el), ['a', 'b']);
});

test('applyOrder：非卡片元素（表头）原地不动', () => {
  const list = h('div');
  const header = h('div', { class: 'title', text: '正在直播' });
  const c1 = h('a', { attrs: { href: '//live.bilibili.com/100001' } });
  const c2 = h('a', { attrs: { href: '//live.bilibili.com/100002' } });
  const c3 = h('a', { attrs: { href: '//live.bilibili.com/100003' } });
  [header, c1, c2, c3].forEach((x) => list.appendChild(x));

  const kids = core.cardKids(list, { requireRoom: true });
  assert.deepStrictEqual(kids, [c1, c2, c3]);

  const order = [{ n: null, r: '100003' }, { n: null, r: '100001' }, { n: null, r: '100002' }];
  assert.strictEqual(core.applyOrder(list, kids, order), true);
  assert.deepStrictEqual(list.children, [header, c3, c1, c2]);
  assert.strictEqual(core.applyOrder(list, core.cardKids(list, { requireRoom: true }), order), false);
});

test('applyOrder：unknownFirst 生效', () => {
  const list = h('div');
  const c1 = h('a', { attrs: { href: '//live.bilibili.com/5001' } });
  const c2 = h('a', { attrs: { href: '//live.bilibili.com/5002' } });
  const c3 = h('a', { attrs: { href: '//live.bilibili.com/5003' } });
  [c1, c2, c3].forEach((x) => list.appendChild(x));

  const kids = core.cardKids(list, { requireRoom: true });
  core.applyOrder(list, kids, [{ n: null, r: '5003' }], { unknownFirst: true });
  assert.deepStrictEqual(list.children, [c1, c2, c3]);
  core.applyOrder(list, core.cardKids(list, { requireRoom: true }), [{ n: null, r: '5003' }], { unknownFirst: false });
  assert.deepStrictEqual(list.children, [c3, c1, c2]);
});

test('mergeOrder：本次顺序在前、旧记录补在后面，昵称/房间号各自去重', () => {
  const merged = core.mergeOrder(
    [{ n: '乙', r: '2' }, { n: '甲', r: '1' }],
    [{ n: '甲', r: '1' }, { n: '丙', r: '3' }],
  );
  assert.deepStrictEqual(merged.map((e) => e.n), ['乙', '甲', '丙']);
});

test('mergeOrder：同一个主播只有昵称/房间号一个信息时也不重复', () => {
  const merged = core.mergeOrder(
    [{ n: '甲', r: null }],
    [{ n: null, r: '1' }],
  );
  assert.deepStrictEqual(merged.map((e) => e.n), ['甲', null]);
});

test('migrateOrder：兼容第一版的字符串顺序', () => {
  const out = core.migrateOrder(['r12345', 'n主播甲', null, { n: '乙', r: '9' }]);
  assert.deepStrictEqual(out, [
    { n: null, r: '12345' },
    { n: '主播甲', r: null },
    { n: '乙', r: '9' },
  ]);
});

test('identityOf allowText：没有昵称也没有房间号时，退化用首行文本', () => {
  const card = h('div', { text: '某个主播' });
  assert.deepStrictEqual(core.identityOf(card), { n: null, r: null });
  assert.deepStrictEqual(core.identityOf(card, { allowText: true }), { n: '某个主播', r: null });
});

test('normalizeName：去掉空白/零宽字符/引号，全角空格也统一', () => {
  assert.strictEqual(core.normalizeName(' 主播 甲 '), '主播甲');
  assert.strictEqual(core.normalizeName('主播\u200b甲'), '主播甲');
  assert.strictEqual(core.normalizeName('“主播甲”'), '主播甲');
  assert.strictEqual(core.normalizeName('主播\u3000甲'), '主播甲');
});

test('dedupeIds：昵称或房间号重叠即合并，并补齐缺失字段', () => {
  const merged = core.dedupeIds([
    { id: { n: '主播甲', r: '101' }, live: true },          // 接口
    { id: { n: '主播甲', r: null }, onPage: true },          // 页面卡片只有昵称
    { id: { n: '别名甲', r: '101' } },                        // 旧记录里名字不同、房间相同
    { id: { n: null, r: '101' } },
  ]);
  assert.strictEqual(merged.length, 1);
  assert.deepStrictEqual(merged[0], {
    n: '主播甲', r: '101', onPage: true, live: true, face: null, cover: null,
  });
});

test('dedupeIds：同名但房间号不同（两个直播间）不合并', () => {
  const merged = core.dedupeIds([
    { id: { n: '同名', r: '201' } },
    { id: { n: '同名', r: '202' } },
  ]);
  assert.strictEqual(merged.length, 2);
});

test('dedupeIds：只有昵称 + 只有房间号的条目会合并成一条', () => {
  const merged = core.dedupeIds([
    { id: { n: '主播乙', r: null } },
    { id: { n: null, r: '302' } },
  ]);
  // 两条信息互不重叠，无法判断是同一人 → 保留两条
  assert.strictEqual(merged.length, 2);
});

test('planOrder：规范化后的昵称能对上记录', () => {
  const entries = [{ el: 'a', id: { n: '主播甲', r: null } }];
  const out = core.planOrder(entries, [{ n: '主播 甲', r: null }], false);
  assert.deepStrictEqual(out.map((x) => x.el), ['a']);
});

console.log(failures ? `\n${failures} 个用例失败` : '\ncore 单测全部通过');
process.exit(failures ? 1 : 0);
