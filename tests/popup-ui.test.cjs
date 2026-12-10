const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const copy = (value) => JSON.parse(JSON.stringify(value));

class ClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  _syncFrom(str) {
    this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
  }
  add(...names) { names.forEach((n) => n && this.set.add(n)); }
  remove(...names) { names.forEach((n) => this.set.delete(n)); }
  contains(name) { return this.set.has(name); }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) { this.set.delete(name); return false; }
      this.set.add(name); return true;
    }
    if (force) { this.set.add(name); return true; }
    this.set.delete(name); return false;
  }
  toString() { return Array.from(this.set).join(' '); }
}

class FakeNode {
  constructor(nodeType, text = '') {
    this.nodeType = nodeType;
    this._text = text;
    this.parentNode = null;
    this.childNodes = [];
  }
  get textContent() {
    if (this.nodeType === 3) return this._text;
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(val) {
    if (this.nodeType === 3) { this._text = String(val ?? ''); return; }
    this.childNodes = [];
    if (val !== '' && val !== null && val !== undefined) {
      this.appendChild(new FakeNode(3, String(val)));
    }
  }
  appendChild(child) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  append(...items) {
    for (const item of items) {
      this.appendChild(typeof item === 'string' ? new FakeNode(3, item) : item);
    }
  }
}

class FakeElement extends FakeNode {
  constructor(tagName, doc) {
    super(1);
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
    this.attributes = new Map();
    this.dataset = {};
    this.style = {
      _props: new Map(),
      setProperty(k, v) { this._props.set(k, v); },
      getPropertyValue(k) { return this._props.get(k) || ''; }
    };
    this.classList = new ClassList(this);
    this.listeners = new Map();
    this.value = '';
    this.disabled = false;
    this.title = '';
    this.type = tagName.toLowerCase() === 'button' ? 'submit' : '';
    this.tabIndex = 0;
  }
  get id() { return this.attributes.get('id') || ''; }
  set id(val) { this.attributes.set('id', String(val)); }
  get className() { return this.classList.toString(); }
  set className(val) { this.classList._syncFrom(val); }
  setAttribute(k, v) {
    const val = String(v);
    this.attributes.set(k, val);
    if (k === 'class') this.classList._syncFrom(val);
    if (k === 'type') this.type = val;
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      this.dataset[camel] = val;
    }
  }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  removeAttribute(k) { this.attributes.delete(k); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(event) {
    event.target = event.target || this;
    event.currentTarget = this;
    event.preventDefault = event.preventDefault || (() => { event.defaultPrevented = true; });
    event.stopPropagation = event.stopPropagation || (() => { event._stopped = true; });
    for (const fn of this.listeners.get(event.type) || []) fn(event);
    if (!event._stopped && this.parentNode && this.parentNode.dispatchEvent) {
      this.parentNode.dispatchEvent(event);
    }
    return !event.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', target: this });
  }
  dblclick() {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'dblclick', target: this });
  }
  focus() { this.ownerDocument.activeElement = this; }
  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  select() {}
  scrollIntoView() {}
  requestSubmit() {
    this.dispatchEvent({ type: 'submit', target: this });
  }
  matches(selector) {
    const parts = selector.split(',').map((s) => s.trim());
    return parts.some((sel) => {
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      if (sel.startsWith('.')) {
        const classes = sel.slice(1).split('.');
        return classes.every((c) => this.classList.contains(c));
      }
      if (sel.includes('[')) {
        const [tagPart, attrPart] = sel.split('[');
        if (tagPart && this.tagName !== tagPart.toUpperCase()) return false;
        const [k, rawV] = attrPart.replace(/\]$/, '').split('=');
        const v = rawV ? rawV.replace(/^["']|["']$/g, '') : null;
        return v === null ? this.attributes.has(k) : this.getAttribute(k) === v;
      }
      if (sel.includes('.')) {
        const [tagPart, ...classes] = sel.split('.');
        return (!tagPart || this.tagName === tagPart.toUpperCase()) && classes.every((c) => this.classList.contains(c));
      }
      return this.tagName === sel.toUpperCase();
    });
  }
  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const results = [];
    const selectors = selector.split(',').map((s) => s.trim());
    const matchDescendant = (el, sel) => {
      const tokens = sel.split(/\s+/);
      if (tokens.length === 1) return el.matches(tokens[0]);
      if (!el.matches(tokens[tokens.length - 1])) return false;
      let ancestor = el.parentNode;
      let idx = tokens.length - 2;
      while (ancestor && ancestor.nodeType === 1 && idx >= 0) {
        if (ancestor.matches(tokens[idx])) idx -= 1;
        ancestor = ancestor.parentNode;
      }
      return idx < 0;
    };
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (selectors.some((sel) => matchDescendant(child, sel))) results.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return results;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

class FakeDocument {
  constructor() {
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
    this.listeners = new Map();
    this.body.parentNode = this;
  }
  createElement(tag) { return new FakeElement(tag, this); }
  createElementNS(_ns, tag) { return new FakeElement(tag, this); }
  createTextNode(text) { return new FakeNode(3, String(text)); }
  querySelector(sel) { return this.documentElement.querySelector(sel); }
  querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(event) {
    event.target = event.target || this.activeElement || this.body;
    event.preventDefault = event.preventDefault || (() => { event.defaultPrevented = true; });
    event.stopPropagation = event.stopPropagation || (() => { event._stopped = true; });
    for (const fn of this.listeners.get(event.type) || []) fn(event);
    return !event.defaultPrevented;
  }
}

function buildPopupDom(doc) {
  const mk = (tag, id, cls = '', parent = null) => {
    const el = doc.createElement(tag);
    if (id) el.id = id;
    if (cls) el.className = cls;
    if (parent) parent.appendChild(el);
    return el;
  };
  const form = mk('form', 'bookmarkForm', 'popup-shell', doc.body);
  const header = mk('header', '', 'p-top', form);
  mk('img', 'siteFavicon', 'hidden', header);
  mk('svg', 'siteFavFallback', '', header);
  const titleInput = mk('input', 'bookmarkTitle', '', header);
  titleInput.type = 'text';
  mk('span', 'existingBadge', 'existing-badge hidden', header);
  const urlInput = mk('input', 'bookmarkUrl', '', header);
  urlInput.type = 'text';
  const openHome = mk('button', 'openHome', 'btn home-btn', header);
  openHome.type = 'button';

  const banner = mk('div', 'existingBanner', 'existing-banner hidden', form);
  mk('span', 'existingHint', '', banner);
  const locateBtn = mk('button', 'locateExisting', 'locate-btn', banner);
  locateBtn.type = 'button';

  const toolbar = mk('div', '', 'p-toolbar', form);
  const searchInput = mk('input', 'folderSearch', '', toolbar);
  searchInput.type = 'search';
  mk('span', 'searchCount', 'search-count-tag hidden', toolbar);
  const clearSearch = mk('button', 'clearSearch', 'search-clear hidden', toolbar);
  clearSearch.type = 'button';
  mk('kbd', 'searchKbd', 'kbd-mini', toolbar);
  const toggleNew = mk('button', 'toggleNewFolder', 'btn new-folder-btn', toolbar);
  toggleNew.type = 'button';
  mk('div', 'recentFolders', 'recents-row hidden', toolbar);

  const newPanel = mk('div', 'newFolderPanel', 'inline-create hidden', form);
  mk('span', 'newFolderTarget', 'inline-create-tag', newPanel);
  const newName = mk('input', 'newFolderName', 'inline-create-input', newPanel);
  newName.type = 'text';
  const createBtn = mk('button', 'createFolder', 'btn primary inline-create-ok', newPanel);
  createBtn.type = 'button';
  const cancelBtn = mk('button', 'cancelNewFolder', 'inline-create-cancel', newPanel);
  cancelBtn.type = 'button';

  const workspace = mk('section', '', 'workspace', form);
  const millerBody = mk('div', 'millerBody', 'miller-body', workspace);
  const left = mk('div', 'millerLeft', 'miller-left', millerBody);
  const leftRootHead = mk('button', 'leftRootHead', 'pane-subhead pane-root-btn hidden', left);
  leftRootHead.type = 'button';
  const leftPlainHead = mk('div', 'leftPlainHead', 'pane-subhead', left);
  mk('span', 'leftTotalCount', 'pane-count', leftPlainHead);
  mk('div', 'leftList', 'left-list', left);

  const right = mk('div', 'millerRight', 'miller-right', millerBody);
  mk('nav', 'rightBreadcrumb', 'right-crumb', right);
  const saveHere = mk('button', 'saveHerePill', 'save-here-pill', right);
  saveHere.type = 'button';
  mk('div', 'rightGrid', 'sub-grid', right);

  const searchBody = mk('div', 'searchBody', 'search-results-body hidden', workspace);
  mk('span', 'searchHeaderLabel', '', searchBody);
  mk('div', 'searchList', 'sr-list', searchBody);

  const footer = mk('footer', '', 'p-footer', form);
  mk('span', 'destPrefix', 'dest-prefix', footer);
  mk('div', 'destPath', 'dest-path', footer);
  mk('span', 'status', 'status hidden', footer);
  mk('span', 'folderHint', 'kbd-hints', footer);
  const cardChoice = mk('div', 'cardChoice', 'card-choice hidden', footer);
  mk('select', 'targetCard', '', cardChoice);
  const removeBtn = mk('button', 'removeBookmark', 'btn danger remove-btn hidden', footer);
  removeBtn.type = 'button';
  const saveBtn = mk('button', 'saveBookmark', 'btn primary save-btn', footer);
  saveBtn.type = 'submit';
}

async function mountPopup(overrides = {}) {
  const tree = overrides.tree || [{
    id: '0', title: '', children: [
      {
        id: '1', title: '书签栏', parentId: '0', folderType: 'bookmarks-bar', children: [
          {
            id: '10', title: 'AI', parentId: '1', children: [
              {
                id: '101', title: 'Agent 工具', parentId: '10', children: [
                  { id: '1011', title: 'MCP 协议', parentId: '101', children: [] },
                  { id: '900', parentId: '101', title: 'Claude Code', url: 'https://claude.ai/code' }
                ]
              },
              { id: '102', title: 'Prompt 工程', parentId: '10', children: [] }
            ]
          },
          {
            id: '20', title: 'Tools Online', parentId: '1', children: [
              { id: '201', title: '设计资源', parentId: '20', children: [] }
            ]
          }
        ]
      },
      { id: '2', title: '其他书签', parentId: '0', children: [] }
    ]
  }];

  const stored = overrides.stored || {
    settings: { theme: 'dark', accentColor: '#14bfa9' },
    apps: [{ id: 'card-1', title: 'AI 精选', categoryId: 'cat-1', sourceMode: 'selection', bookmarkRefs: [] }],
    categories: [{ id: 'cat-1', name: '工作台' }],
    quickBookmarkRecentFolders: ['101', '20']
  };

  const tab = overrides.tab || {
    title: 'Anthropic Docs',
    url: 'https://docs.anthropic.com/en/home',
    favIconUrl: 'https://docs.anthropic.com/favicon.ico'
  };

  const writes = [];
  let closed = false;
  let seq = 5000;
  const allNodes = () => {
    const out = [];
    const walk = (list) => (list || []).forEach((n) => { out.push(n); walk(n.children); });
    walk(tree);
    return out;
  };

  const doc = new FakeDocument();
  buildPopupDom(doc);

  const GG = {
    api: {
      bookmarks: {
        getTree: async () => copy(tree),
        getChildren: async (id) => copy(allNodes().find((n) => n.id === id).children || []),
        create: async (data) => {
          writes.push({ method: 'create', ...data });
          const node = { id: String(++seq), ...data };
          if (!node.url) node.children = [];
          allNodes().find((n) => n.id === data.parentId).children.push(node);
          return copy(node);
        },
        update: async (id, data) => {
          writes.push({ method: 'update', id, ...data });
          const node = allNodes().find((n) => n.id === id);
          Object.assign(node, data);
          return copy(node);
        },
        move: async (id, data) => {
          writes.push({ method: 'move', id, ...data });
          const node = allNodes().find((n) => n.id === id);
          const oldParent = allNodes().find((n) => n.id === node.parentId);
          oldParent.children = oldParent.children.filter((n) => n.id !== id);
          allNodes().find((n) => n.id === data.parentId).children.push(node);
          node.parentId = data.parentId;
          return copy(node);
        },
        remove: async (id) => {
          writes.push({ method: 'remove', id });
          const node = allNodes().find((n) => n.id === id);
          const parent = allNodes().find((n) => n.id === node.parentId);
          parent.children = parent.children.filter((n) => n.id !== id);
        }
      },
      storage: {
        get: async (keys) => {
          if (typeof keys === 'string') return copy({ [keys]: stored[keys] });
          const res = {};
          (keys || []).forEach((k) => { res[k] = stored[k]; });
          return copy(res);
        },
        set: async (obj) => { Object.assign(stored, copy(obj)); }
      },
      tabs: {
        query: async () => [copy(tab)],
        create: async (opts) => { writes.push({ method: 'tabs.create', ...opts }); }
      },
      runtime: {
        getURL: (p) => 'chrome-extension://test/' + p
      }
    }
  };

  const win = {
    GG,
    document: doc,
    URL,
    setTimeout,
    clearTimeout,
    close: () => { closed = true; }
  };

  const context = vm.createContext({
    window: win,
    self: win,
    document: doc,
    GG,
    URL,
    setTimeout,
    clearTimeout
  });

  for (const rel of ['../lib/card-bookmarks.js', '../lib/quick-bookmark.js', '../pages/popup/popup.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, rel), 'utf8'), context);
  }

  doc.dispatchEvent({ type: 'DOMContentLoaded' });
  await new Promise((r) => setTimeout(r, 15));

  return { doc, win, tree, stored, writes, isClosed: () => closed };
}

test('Miller 2-column linkage, multi-level drill-down, and breadcrumb navigation', async () => {
  const { doc } = await mountPopup();
  assert.equal(doc.documentElement.dataset.theme, 'dark');
  assert.equal(doc.documentElement.style.getPropertyValue('--accent'), '#14bfa9');
  // Recent folder '101' (Agent 工具) is selected -> left active is '10' (AI), right shows AI's children
  assert.equal(doc.querySelector('#destPath').textContent, '书签栏 › AI › Agent 工具');
  assert.equal(doc.querySelectorAll('#leftList .l-row').length, 3); // AI, Tools Online, 其他书签
  const nonGhostCards = () => doc.querySelectorAll('#rightGrid .f-card').filter((c) => !c.classList.contains('ghost'));
  assert.equal(nonGhostCards().length, 2); // Agent 工具, Prompt 工程

  // Drill down into level-3 folder via sub-button on Agent 工具 card
  const drillBtn = doc.querySelector('#rightGrid .f-card-sub');
  assert.ok(drillBtn);
  drillBtn.click();
  assert.equal(doc.querySelector('#destPath').textContent, '书签栏 › AI › Agent 工具');
  const level3Cards = nonGhostCards();
  assert.equal(level3Cards.length, 1);
  assert.match(level3Cards[0].textContent, /MCP 协议/);

  // Select level-3 card
  level3Cards[0].click();
  assert.equal(doc.querySelector('#destPath').textContent, '书签栏 › AI › Agent 工具 › MCP 协议');

  // Click 'AI' breadcrumb to go back up
  const crumbs = doc.querySelectorAll('#rightBreadcrumb .crumb-btn');
  const aiCrumb = crumbs.find((c) => c.textContent === 'AI');
  assert.ok(aiCrumb);
  aiCrumb.click();
  assert.equal(doc.querySelector('#destPath').textContent, '书签栏 › AI');
  assert.equal(nonGhostCards().length, 2);

  // Switch left category to Tools Online
  const toolsRow = doc.querySelectorAll('#leftList .l-row').find((r) => r.textContent.includes('Tools Online'));
  toolsRow.click();
  assert.equal(doc.querySelector('#destPath').textContent, '书签栏 › Tools Online');
  assert.match(doc.querySelector('#rightGrid').textContent, /设计资源/);
});

test('real-time flat search highlights terms with safe mark nodes and Esc returns to Miller view', async () => {
  const { doc } = await mountPopup();
  const search = doc.querySelector('#folderSearch');
  search.value = 'mcp';
  search.dispatchEvent({ type: 'input', target: search });

  assert.equal(doc.querySelector('#millerBody').classList.contains('hidden'), true);
  assert.equal(doc.querySelector('#searchBody').classList.contains('hidden'), false);
  const marks = doc.querySelectorAll('#searchList mark.hl');
  assert.ok(marks.length >= 2);
  assert.equal(marks[0].textContent.toLowerCase(), 'mcp');
  assert.equal(doc.querySelector('#destPath').textContent, '书签栏 › AI › Agent 工具 › MCP 协议');

  // Press Escape to clear search
  doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: search });
  assert.equal(search.value, '');
  assert.equal(doc.querySelector('#millerBody').classList.contains('hidden'), false);
  assert.equal(doc.querySelector('#searchBody').classList.contains('hidden'), true);
});

test('inline new folder keeps folder list visible and selects newly created folder', async () => {
  const { doc, writes } = await mountPopup();
  doc.querySelector('#toggleNewFolder').click();

  assert.equal(doc.querySelector('#newFolderPanel').classList.contains('hidden'), false);
  // Miller workspace remains visible!
  assert.equal(doc.querySelector('#millerBody').classList.contains('hidden'), false);
  assert.match(doc.querySelector('#newFolderTarget').textContent, /书签栏 \/ AI \/ Agent 工具/);

  const nameInput = doc.querySelector('#newFolderName');
  nameInput.value = 'API 文档';
  doc.dispatchEvent({ type: 'keydown', key: 'Enter', target: nameInput });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(writes.some((w) => w.method === 'create' && w.title === 'API 文档' && w.parentId === '101'), true);
  assert.equal(doc.querySelector('#newFolderPanel').classList.contains('hidden'), true);
  assert.equal(doc.querySelector('#destPath').textContent, '书签栏 › AI › Agent 工具 › API 文档');
  assert.equal(doc.querySelector('#status').textContent, '已创建并选中「API 文档」');

  // Reusing an existing sibling folder name distinguishes the status message
  const aiRow = doc.querySelectorAll('#leftList .l-row').find((r) => r.textContent.includes('AI'));
  aiRow.click();
  doc.querySelector('#toggleNewFolder').click();
  nameInput.value = 'Prompt 工程';
  doc.dispatchEvent({ type: 'keydown', key: 'Enter', target: nameInput });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(doc.querySelector('#destPath').textContent, '书签栏 › AI › Prompt 工程');
  assert.equal(doc.querySelector('#status').textContent, '已存在同名文件夹，已选中「Prompt 工程」');
});

test('existing bookmark detection supports moving and two-step removal', async () => {
  const { doc, writes } = await mountPopup({
    tab: { title: 'Claude Code', url: 'https://claude.ai/code', favIconUrl: '' }
  });

  assert.equal(doc.querySelector('#existingBadge').classList.contains('hidden'), false);
  assert.equal(doc.querySelector('#existingBanner').classList.contains('hidden'), false);
  assert.equal(doc.querySelector('#saveBookmark').textContent, '保存修改 ↵');
  assert.equal(doc.querySelector('#removeBookmark').classList.contains('hidden'), false);

  // Select Prompt 工程 -> switches to 移动书签 ↵
  const promptCard = doc.querySelectorAll('#rightGrid .f-card').find((c) => c.textContent.includes('Prompt 工程'));
  promptCard.click();
  assert.equal(doc.querySelector('#destPrefix').textContent, '移至');
  assert.equal(doc.querySelector('#saveBookmark').textContent, '移动书签 ↵');

  // Two-step remove: first click asks confirmation, second click deletes
  const removeBtn = doc.querySelector('#removeBookmark');
  removeBtn.click();
  assert.equal(removeBtn.textContent, '确认移除？');
  assert.equal(writes.length, 0);

  removeBtn.click();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(writes, [{ method: 'remove', id: '900' }]);
  assert.equal(doc.querySelector('#existingBadge').classList.contains('hidden'), true);
  assert.equal(doc.querySelector('#saveBookmark').textContent, '保存书签 ↵');
});

test('direct title and URL editing saves edited values to selected folder', async () => {
  const { doc, writes } = await mountPopup();
  const titleInput = doc.querySelector('#bookmarkTitle');
  const urlInput = doc.querySelector('#bookmarkUrl');

  titleInput.value = '自定义标题';
  urlInput.value = 'https://custom.example.org/docs';
  urlInput.dispatchEvent({ type: 'input', target: urlInput });

  doc.querySelector('#bookmarkForm').requestSubmit();
  await new Promise((r) => setTimeout(r, 15));

  assert.deepEqual(writes, [{
    method: 'create',
    parentId: '101',
    title: '自定义标题',
    url: 'https://custom.example.org/docs'
  }]);
  assert.equal(doc.querySelector('#saveBookmark').textContent, '已保存 ✓');
});

test('XSS payloads in folder names, titles, URLs, and search queries are strictly escaped via textContent', async () => {
  const xss = '<img src=x onerror=alert(1)>';
  const popupSource = fs.readFileSync(path.join(__dirname, '../pages/popup/popup.js'), 'utf8');
  assert.equal(popupSource.includes('innerHTML'), false, 'popup.js must never use innerHTML');

  const { doc } = await mountPopup({
    tab: { title: xss, url: 'https://example.com/?q=' + encodeURIComponent(xss), favIconUrl: 'javascript:alert(1)' },
    tree: [{
      id: '0', title: '', children: [
        {
          id: '1', title: '书签栏', parentId: '0', folderType: 'bookmarks-bar', children: [
            { id: '10', title: xss, parentId: '1', children: [] }
          ]
        }
      ]
    }],
    stored: { settings: { theme: 'dark' }, apps: [], categories: [], quickBookmarkRecentFolders: ['10'] }
  });

  // Malicious javascript: favicon rejected
  assert.equal(doc.querySelector('#siteFavicon').classList.contains('hidden'), true);
  // Folder name rendered as literal text, not an <img> element
  assert.equal(doc.querySelectorAll('#leftList img').length, 0);
  assert.ok(doc.querySelector('#leftList').textContent.includes(xss));

  // Search highlighting also builds only <mark> text nodes, zero injected <img>
  const search = doc.querySelector('#folderSearch');
  search.value = '<img';
  search.dispatchEvent({ type: 'input', target: search });
  assert.equal(doc.querySelectorAll('#searchList img').length, 0);
  const marks = doc.querySelectorAll('#searchList mark.hl');
  assert.ok(marks.length >= 1);
  assert.equal(marks[0].textContent, '<img');
});

test('keyboard workflow: / focuses search, arrows navigate Miller panes and drill levels, Esc closes popup', async () => {
  const { doc, isClosed } = await mountPopup();
  const search = doc.querySelector('#folderSearch');
  assert.equal(doc.activeElement, search);

  // Move left from right pane (Agent 工具) to left pane (AI)
  doc.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', target: search });
  assert.equal(doc.querySelector('#destPath').textContent, '书签栏 › AI');

  // Move right back into AI's first child (Agent 工具)
  doc.dispatchEvent({ type: 'keydown', key: 'ArrowRight', target: search });
  assert.equal(doc.querySelector('#destPath').textContent, '书签栏 › AI › Agent 工具');

  // Move right again to drill into level 3 (MCP 协议)
  doc.dispatchEvent({ type: 'keydown', key: 'ArrowRight', target: search });
  assert.equal(doc.querySelector('#destPath').textContent, '书签栏 › AI › Agent 工具 › MCP 协议');

  // Esc pops back up from level 3 to level 2 without closing popup
  doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: search });
  assert.equal(isClosed(), false);
  assert.equal(doc.querySelector('#destPath').textContent, '书签栏 › AI › Agent 工具');

  // Esc inside title or URL input blurs first instead of closing the popup
  const titleInput = doc.querySelector('#bookmarkTitle');
  titleInput.focus();
  doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: titleInput });
  assert.equal(isClosed(), false);
  assert.equal(doc.activeElement, doc.body);

  const urlInput = doc.querySelector('#bookmarkUrl');
  urlInput.focus();
  doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: urlInput });
  assert.equal(isClosed(), false);
  assert.equal(doc.activeElement, doc.body);

  // Next Esc closes the popup
  doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: doc.body });
  assert.equal(isClosed(), true);
});
