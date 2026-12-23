/* GG Bookmark - new tab page logic */

(() => {
  'use strict';

  const state = {
    settings: {},
    apps: [],             // Folder cards or ordered native bookmark selections.
    categories: [],       // [{ id, name }]
    activeCategory: null,
    cards: [],            // category filter result -> workspace order [{appId, categoryId}]
    history: [],          // undo stack
    trash: [],
    pinned: []            // 置顶快速访问 [{ id, url, title }]
  };

  let cardOrder = [];     // persisted order of {appId} among current category
  let categoryOrders = {}; // 各分类的卡片顺序，跨分类拖动时同时更新来源和目标
  let suppressCardRender = false; // 拖拽高度等局部操作时，避免 onChanged 触发全量重渲染
  let lastCols = null;    // 上一次渲染时的列数，用于列数变化时的比例映射

  // ---------- DOM ----------
  const $ = (s) => document.querySelector(s);
  const grid = $('#grid');
  const catsBar = $('#catsBar');
  const pinbarItems = $('#pinbarItems');

  // ---------- Persistence ----------
  async function loadPersistent() {
    const data = await GG.api.storage.get(['apps', 'categories', 'orderByCat', 'activeCat', 'settings', 'pinned']);
    state.settings = Object.assign({}, GG.DEFAULTS, data.settings || {});
    window.__ggSettings = state.settings;
    state.apps = data.apps || [];
    state.categories = data.categories || [];
    if (!state.categories.length) {
      state.categories = [{ id: 'cat0', name: '主要' }, { id: 'cat1', name: '工具' }, { id: 'cat2', name: '游戏' }];
    }
    state.activeCategory = data.activeCat || (state.categories[0] && state.categories[0].id) || null;
    state.pinned = Array.isArray(data.pinned) ? data.pinned : [];
    categoryOrders = data.orderByCat || {};
    cardOrder = (categoryOrders[state.activeCategory] || []).slice();
  }

  async function persist() {
    // 本页面自己的保存已自行触发渲染，抑制 onChanged 触发的重复 reloadAndRender；
    // 仅外部来源（设置页导入/清除）的 onChanged 会执行 reloadAndRender。
    suppressCardRender = true;
    try {
      categoryOrders[state.activeCategory] = cardOrder.slice();
      const snapshot = structuredClone({
        apps: state.apps,
        categories: state.categories,
        activeCat: state.activeCategory,
        orderByCat: categoryOrders,
        pinned: state.pinned
      });
      const data = await GG.api.storage.get('orderByCat');
      snapshot.orderByCat = Object.assign({}, data.orderByCat, snapshot.orderByCat);
      await GG.api.storage.set(snapshot);
    } finally {
      suppressCardRender = false;
    }
  }

  // 保存设置：以 state.settings 为准，但同步元数据字段强制取 storage 最新值。
  // 避免用页面内存中可能过期的 state.settings 整体覆盖 storage，导致同步误判远端变更。
  // 另外：页面只把「本页实际编辑过的字段」合并到最新 storage 上，绝不整体覆盖。
  // 否则一个长时间打开的旧起始页（内存里的 state.settings 已过期），若在其它页面/设置页
  // 改过外观后又被触发保存，会把别人的新设置覆盖回旧值（两套设置竞态）。
  const editedSettingsKeys = new Set();
  // 记录本页编辑了某个设置字段（编辑后需保存该字段）
  function editSetting(key, value) {
    state.settings[key] = value;
    editedSettingsKeys.add(key);
  }
  async function saveSettingsPreservingSyncMeta() {
    const latest = await GG.api.storage.get('settings');
    const ls = (latest && latest.settings) || {};
    // 以最新 storage 为基准，仅覆盖本页本次实际编辑过的字段
    const merged = Object.assign({}, ls);
    for (const k of editedSettingsKeys) {
      merged[k] = state.settings[k];
    }
    editedSettingsKeys.clear();
    // 同步元数据字段永远以最新 storage 为准，不被页面内存/本次编辑覆盖
    // 注意：lastLocalChangeAt 由保存动作本身标记（表示“本地改了，需要上传”），
    // 不应在此被强制保留回 storage 旧值，否则设置更改后无法触发上传。
    for (const k of ['lastSyncAt', 'lastRemoteModified', 'lastRemoteETag', 'lastRemoteHash', 'lastSyncedFingerprint', 'configVersion']) {
      const strDefault = (k === 'lastSyncedFingerprint' || k === 'lastRemoteETag' || k === 'lastRemoteHash');
      merged[k] = ls[k] || (strDefault ? '' : 0);
    }
    state.settings = merged;
    await GG.saveSettings(merged);
    return merged;
  }

  // ---------- Background image ----------
  // 自定义本地图片：settings 里存的是 blob:文件名 引用，真实图片 Blob 存在 IndexedDB
  const BG_DB = 'gg-bookmark';
  const BG_STORE = 'backgroundImages';
  function openBgDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(BG_DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(BG_STORE)) {
          req.result.createObjectStore(BG_STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function getBgBlob(key) {
    try {
      const db = await openBgDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(BG_STORE, 'readonly');
        const req = tx.objectStore(BG_STORE).get(key);
        req.onsuccess = () => resolve(req.result ? req.result.blob : null);
        req.onerror = () => reject(req.error);
      });
    } catch (e) {
      return null;
    }
  }
  async function resolveBgImage(value) {
    if (value && value.startsWith('preset:')) {
      const name = value.slice('preset:'.length);
      return GG.api.runtime.getURL('pics/wallpapers/' + name);
    }
    if (value && value.startsWith('blob:')) {
      // 用 object URL（而非超大 data URL）作为 background-image，支持任意大图片
      const blob = await getBgBlob(value.slice('blob:'.length));
      return blob ? URL.createObjectURL(blob) : '';
    }
    return value;
  }
  async function applyBg() {
    const bg = $('.gg-bg');
    const s = state.settings;
    const hasImage = (s.backgroundStyle === 'image' || s.backgroundStyle === 'preset') && s.backgroundImage;
    bg.dataset.style = hasImage ? 'image'
      : (s.backgroundStyle === 'color' ? 'color'
      : (s.backgroundStyle === 'gradient' ? 'gradient' : 'default'));
    bg.style.setProperty('--bg-image', `url("${await resolveBgImage(s.backgroundImage)}")`);
    bg.style.setProperty('--bg-blur', `${s.backgroundBlur || 0}px`);
    bg.style.setProperty('--bg-dim', `${s.backgroundDim ?? 0.15}`);
    // 纯色背景：从 backgroundImage（color:#hex 引用）解析出颜色
    if (s.backgroundStyle === 'color' && s.backgroundImage && s.backgroundImage.startsWith('color:')) {
      bg.style.setProperty('--bg-color', s.backgroundImage.slice('color:'.length));
    }
    document.documentElement.style.setProperty('--accent-color', s.accentColor);
    document.documentElement.style.setProperty('--accent', s.accentColor);
    document.documentElement.style.setProperty('--accent-2', s.accentColor);
    document.documentElement.dataset.fontSize = s.fontSize || 'medium';
    document.documentElement.dataset.theme = s.theme || 'dark';
    document.querySelectorAll('.theme-btn').forEach((b) => {
      b.classList.toggle('active', (b.dataset.theme === (s.theme || 'dark')));
    });
    applyGlass();
    applyCardCols();
  }

  // 应用磨砂玻璃设置（顶部工具栏/卡片/置顶行的模糊度、背景颜色与透明度）
  function applyGlass() {
    const s = state.settings;
    const blur = (typeof s.glassBlur === 'number' && s.glassBlur >= 0) ? s.glassBlur : 20;
    const op = (typeof s.glassOpacity === 'number' && s.glassOpacity >= 0 && s.glassOpacity <= 1) ? s.glassOpacity : 0.06;
    let color = s.glassColor || '#ffeec2';
    // 解析颜色为 rgb
    let r = 255, g = 255, b = 255;
    if (/^#([0-9a-f]{6})$/i.test(color)) {
      r = parseInt(color.slice(1, 3), 16);
      g = parseInt(color.slice(3, 5), 16);
      b = parseInt(color.slice(5, 7), 16);
    }
    document.documentElement.style.setProperty('--glass-blur', blur + 'px');
    document.documentElement.style.setProperty('--panel-bg', `rgba(${r}, ${g}, ${b}, ${op})`);
  }

  // 应用固定卡片列数与最小宽度（CSS 变量，供 .grid 使用）
  function applyCardCols() {
    const s = state.settings;
    const cols = Math.max(1, Math.min(Number(s.cardCols) || 5, 8));
    const minW = Math.max(160, Number(s.cardMinWidth) || 280);
    document.documentElement.style.setProperty('--card-cols', String(cols));
    document.documentElement.style.setProperty('--card-min-width', minW + 'px');
  }

  // 更新横向滚动指示器：仅当 .scroll 可横向滚动时显示，并同步 bar 位置
  const hscroll = document.getElementById('hscroll');
  const hscrollBar = document.getElementById('hscrollBar');
  function updateHScroll() {
    if (!hscroll || !hscrollBar) return;
    const sc = document.getElementById('scroll');
    if (!sc) return;
    const maxScroll = sc.scrollWidth - sc.clientWidth;
    const canScroll = maxScroll > 1;
    hscroll.classList.toggle('visible', canScroll);
    if (!canScroll) return;
    const barW = Math.max(30, sc.clientWidth / sc.scrollWidth * 100);
    hscrollBar.style.width = barW + '%';
    const ratio = maxScroll > 0 ? sc.scrollLeft / maxScroll : 0;
    const trackW = hscroll.clientWidth - hscrollBar.offsetWidth;
    hscrollBar.style.left = Math.max(0, trackW * ratio) + 'px';
  }
  // 点击/拖动指示器定位：bar 中心跟随鼠标，内容滚动到对应比例
  function wireHScroll() {
    if (!hscroll) return;
    const sc = document.getElementById('scroll');
    let dragging = false;
    let grabOffset = 0; // 按下时鼠标相对 bar 左边缘的偏移
    const scrollFromMouse = (clientX) => {
      const rect = hscroll.getBoundingClientRect();
      const trackW = hscroll.clientWidth - hscrollBar.offsetWidth;
      let x = clientX - rect.left - grabOffset;
      x = Math.max(0, Math.min(x, trackW));
      const frac = trackW > 0 ? x / trackW : 0;
      sc.scrollLeft = frac * (sc.scrollWidth - sc.clientWidth);
    };
    hscroll.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const rect = hscroll.getBoundingClientRect();
      grabOffset = e.clientX - rect.left - hscrollBar.offsetLeft;
      dragging = true;
      scrollFromMouse(e.clientX);
    });
    document.addEventListener('mousemove', (e) => { if (dragging) scrollFromMouse(e.clientX); });
    document.addEventListener('mouseup', () => { dragging = false; });
    document.getElementById('scroll').addEventListener('scroll', updateHScroll, true);
    window.addEventListener('resize', updateHScroll);
    setTimeout(updateHScroll, 300); // 布局稳定后再检查一次
  }

  // 同步引擎自动维护的元数据字段——它们的变化不代表用户真正修改了设置，不应触发「设置更改时」同步。
  const SYNC_META_KEYS = ['lastSyncAt', 'lastLocalChangeAt', 'lastRemoteModified', 'lastRemoteETag', 'lastRemoteHash', 'lastSyncedFingerprint', 'configVersion'];
  // 比较两份设置，忽略同步元数据字段，判断实质内容是否变化。
  function settingsSubstantiallyChanged(prev, next) {
    // 两边都用默认值补齐，避免因默认值字段差异导致误判
    prev = Object.assign({}, GG.DEFAULTS, prev || {});
    next = Object.assign({}, GG.DEFAULTS, next || {});
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
    for (const k of keys) {
      if (SYNC_META_KEYS.includes(k)) continue;
      const a = prev[k];
      const b = next[k];
      if (k === 'sync') {
        // 同步配置单独比较（密码等可能变动，仍视为设置更改）
        if (JSON.stringify(a || {}) !== JSON.stringify(b || {})) return true;
        continue;
      }
      // 简单值 / 数组 / 对象的浅序列化比较
      const sa = (typeof a === 'object' && a !== null) ? JSON.stringify(a) : String(a);
      const sb = (typeof b === 'object' && b !== null) ? JSON.stringify(b) : String(b);
      if (sa !== sb) return true;
    }
    return false;
  }


  // ---------- Search ----------
  function renderSearchEngine() {
    const se = GG.SEARCH_ENGINES[state.settings.searchEngine] || GG.SEARCH_ENGINES.bing;
    const seIcon = $('#seIcon');
    seIcon.style.backgroundImage = `url("../../icons/se/${state.settings.searchEngine}.svg")`;
    $('#searchInput').placeholder = `搜索（${se.name}）...`;
  }
  function doSearch() {
    const q = $('#searchInput').value.trim();
    if (!q) return;
    const se = GG.SEARCH_ENGINES[state.settings.searchEngine] || GG.SEARCH_ENGINES.bing;
    GG.api.tabs.update({ url: se.url.replace('{q}', encodeURIComponent(q)) });
  }

  // ---------- 置顶快速访问 ----------
  const PIN_MIME = 'application/x-gg-pin';
  function renderPinbar() {
    const bar = $('#pinbar');
    if (!bar) return;
    // 空置顶时隐藏整行
    bar.classList.toggle('empty', !state.pinned.length);
    pinbarItems.innerHTML = '';
    state.pinned.forEach((pin, idx) => {
      const el = document.createElement('div');
      el.className = 'pin-item';
      el.dataset.url = pin.url;
      el.dataset.idx = idx;
      el.draggable = true;

      const ico = document.createElement('span');
      ico.className = 'pin-ico';
      GG.renderFavicon(ico, pin.url, pin.title, (state.settings && state.settings.faviconSource) || GG.DEFAULTS.faviconSource);

      const name = document.createElement('span');
      name.className = 'pin-name';
      name.textContent = pin.title || hostOf(pin.url);
      name.dataset.tip = pin.url;

      el.append(ico, name);
      el.addEventListener('click', (e) => {
        // Ctrl/Cmd + 左键：后台打开，停留在本页
        if (e.ctrlKey || e.metaKey) { GG.api.tabs.create({ url: pin.url, active: false }); return; }
        if (state.settings && state.settings.openInPlace) { GG.api.tabs.update({ url: pin.url }); return; }
        GG.api.tabs.create({ url: pin.url });
      });
      el.addEventListener('auxclick', (e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        GG.api.tabs.create({ url: pin.url, active: false });
      });
      el.addEventListener('contextmenu', (e) => { e.preventDefault(); openPinMenu(e, idx, el); });
      el.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData(PIN_MIME, String(idx));
        e.dataTransfer.effectAllowed = 'move';
        el.classList.add('dragging');
      });
      el.addEventListener('dragend', () => {
        el.classList.remove('dragging');
        document.querySelectorAll('.pin-item.drop-target').forEach((p) => p.classList.remove('drop-target'));
      });
      el.addEventListener('dragover', (e) => {
        if (!e.dataTransfer.types.includes(PIN_MIME)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        document.querySelectorAll('.pin-item.drop-target').forEach((p) => p.classList.remove('drop-target'));
        el.classList.add('drop-target');
      });
      el.addEventListener('dragleave', (e) => {
        if (el.contains(e.relatedTarget)) return;
        el.classList.remove('drop-target');
      });
      el.addEventListener('drop', (e) => {
        if (!e.dataTransfer.types.includes(PIN_MIME)) return;
        e.preventDefault();
        el.classList.remove('drop-target');
        const from = Number(e.dataTransfer.getData(PIN_MIME));
        const to = idx;
        if (from === to) return;
        const arr = state.pinned.slice();
        const [it] = arr.splice(from, 1);
        arr.splice(to, 0, it);
        state.pinned = arr;
        persist();
        renderPinbar();
      });

      pinbarItems.appendChild(el);
    });
  }

  let pinMenuEl = null;
  function openPinMenu(e, idx, el) {
    closePinMenu();
    const pin = state.pinned[idx];
    if (!pin) return;
    const menu = document.createElement('div');
    menu.className = 'menu glass pin-ctx';
    const items = [
      { label: '在新标签打开', ic: 'external', fn: () => GG.api.tabs.create({ url: pin.url }) },
      { label: '复制链接', ic: 'copy', fn: () => navigator.clipboard.writeText(pin.url).then(() => GG.toast.show('已复制链接', 'success')) },
      { label: '编辑书签', ic: 'settings', fn: () => editPin(idx) },
      { label: '取消置顶', ic: 'backspace', fn: () => removePin(idx), danger: true }
    ];
    items.forEach((it) => {
      const b = document.createElement('button');
      b.className = 'menu-item' + (it.danger ? ' danger' : '');
      b.innerHTML = GG.icon(it.ic) + '<span></span>';
      b.querySelector('span').textContent = it.label;
      b.addEventListener('click', () => { closePinMenu(); it.fn(); });
      menu.appendChild(b);
    });
    document.body.appendChild(menu);
    pinMenuEl = menu;
    const x = Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8);
    const y = Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8);
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
  }
  function closePinMenu() {
    if (pinMenuEl) { pinMenuEl.remove(); pinMenuEl = null; }
  }
  function removePin(idx) {
    state.pinned.splice(idx, 1);
    persist();
    renderPinbar();
  }
  function editPin(idx) {
    const pin = state.pinned[idx];
    if (!pin) return;
    if (!GG.bookmarkEditor) return;
    GG.bookmarkEditor.open({
      title: pin.title,
      url: pin.url,
      onSave: (data) => {
        pin.title = data.title || pin.title;
        pin.url = data.url || pin.url;
        persist();
        renderPinbar();
        GG.toast.show('已更新置顶', 'success');
      }
    });
  }
  function addPin(url, title) {
    if (!url) return;
    if (!state.pinned.some((p) => p.url === url)) {
      state.pinned.push({ id: 'pin_' + Date.now(), url, title: title || '' });
      persist();
      renderPinbar();
    }
  }
  function wirePinbar() {
    const addBtn = $('#pinbarAdd');
    if (addBtn) addBtn.addEventListener('click', () => openPinAddPicker());
    const clearBtn = $('#pinbarClear');
    if (clearBtn) clearBtn.addEventListener('click', () => {
      if (!state.pinned.length) return;
      if (!confirm('确定清除所有置顶项？')) return;
      state.pinned = [];
      persist();
      renderPinbar();
      GG.toast.show('已清除所有置顶', 'success');
    });
  }
  // 从书签选择置顶项（+ 按钮）：引导输入网址，或提示右键书签项置顶
  async function openPinAddPicker() {
    const chosen = prompt('输入要置顶的网址：\n\n更便捷的方式：在卡片里的书签上右键 → 选择「置顶到快速访问」\n\n示例：https://example.com');
    if (!chosen) return;
    let url = chosen.trim();
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    if (!url) return;
    addPin(url, hostOf(url));
    GG.toast.show('已添加到置顶', 'success');
  }

  // ---------- Categories ----------
  function renderCats() {
    catsBar.innerHTML = '';
    state.categories.forEach((cat) => {
      const b = document.createElement('button');
      b.className = 'cat' + (cat.id === state.activeCategory ? ' active' : '');
      b.dataset.id = cat.id;
      b.innerHTML = `<span class="cat-name"></span>`;
      b.querySelector('.cat-name').textContent = cat.name;
      b.addEventListener('click', () => setActiveCategory(cat.id));
      setupCategoryCardDrop(b, cat.id);
      b.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openCatMenu(e, cat);
      });
      catsBar.appendChild(b);
    });
    // single "+" button at the far right of the category bar
    const add = document.createElement('button');
    add.className = 'cat cat-add';
    add.dataset.tip = '新建分类';
    add.textContent = '＋';
    add.addEventListener('click', (e) => { e.stopPropagation(); addCategory(); });
    catsBar.appendChild(add);
  }

  // Right-click context menu for a category (rename / delete / add).
  let catMenuEl = null;
  function openCatMenu(e, cat) {
    closeCatMenu();
    const menu = document.createElement('div');
    menu.className = 'menu glass cat-ctx';
    const items = [
      { label: '重命名', fn: () => renameCategory(cat.id) },
      { label: '新建分类', fn: () => addCategory() },
      { label: '删除分类', danger: true, fn: () => removeCategory(cat.id) },
    ];
    items.forEach((it) => {
      const b = document.createElement('button');
      b.className = 'menu-item' + (it.danger ? ' danger' : '');
      b.textContent = it.label;
      b.addEventListener('click', () => { closeCatMenu(); it.fn(); });
      menu.appendChild(b);
    });
    document.body.appendChild(menu);
    catMenuEl = menu;
    // position near the cursor, clamped to viewport
    const x = Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8);
    const y = Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8);
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
  }
  function closeCatMenu() {
    if (catMenuEl) { catMenuEl.remove(); catMenuEl = null; }
  }

  function renameCategory(id) {
    const cat = state.categories.find((c) => c.id === id);
    if (!cat) return;
    const name = prompt('重命名分类：', cat.name);
    if (!name || !name.trim()) return;
    cat.name = name.trim();
    persist();
    renderCats();
  }

  function setActiveCategory(id) {
    categoryOrders[state.activeCategory] = cardOrder.slice();
    state.activeCategory = id;
    cardOrder = (categoryOrders[id] || []).slice();
    renderAll();
  }

  function addCategory() {
    const name = prompt('输入分类名称：', '新分类');
    if (!name || !name.trim()) return;
    state.categories.push({ id: 'cat_' + Date.now(), name: name.trim() });
    persist();
    renderCats();
  }

  function removeCategory(id) {
    if (!confirm('删除分类及其下的卡片？')) return;
    const removed = []; // for undo handled elsewhere
    state.apps = state.apps.map((a) => { const c = a.categoryId; if (c === id) removed.push(a); return a; }).filter((a) => a.categoryId !== id);
    state.categories = state.categories.filter((c) => c.id !== id);
    if (state.activeCategory === id) {
      state.activeCategory = (state.categories[0] && state.categories[0].id) || null;
    }
    pushUndo({ type: 'removeCategory', categoryId: id, apps: removed, name: removed.length });
    persist().then(renderAll);
  }

  // ---------- Cards (apps) ----------
  function activeCards() {
    return state.apps.filter((a) => a.categoryId === state.activeCategory);
  }

  function reorderCards() {
    const active = activeCards();
    const orderMap = new Map(cardOrder.map((o, i) => [o.appId, i]));
    active.sort((a, b) => {
      const ia = orderMap.has(a.id) ? orderMap.get(a.id) : Infinity;
      const ib = orderMap.has(b.id) ? orderMap.get(b.id) : Infinity;
      return ia === ib ? a.title.localeCompare(b.title, 'zh') : ia - ib;
    });
    return active;
  }

  function appendOrder(appId) {
    if (!cardOrder.some((o) => o.appId === appId)) cardOrder.push({ appId });
  }

  // ---------- Tile (bookmark) ----------
  const tileRenders = new WeakMap();
  function selectionIndexForRender() {
    let index;
    return () => (index ||= GG.api.bookmarks.getTree().then(GG.CardBookmarks.indexById));
  }
  async function buildTiles(card, folderId, recursive, app, selectionIndex) {
    const version = (tileRenders.get(card) || 0) + 1;
    tileRenders.set(card, version);
    let bookmarks = [];
    if (GG.CardBookmarks.isSelection(app)) {
      try { bookmarks = GG.CardBookmarks.listFromIndex(app, await selectionIndex()); } catch (e) { /* Keep card usable if loading fails. */ }
    } else {
      let list;
      try { list = await GG.api.bookmarks.getChildren(folderId); } catch (e) { list = []; }
      const items = list || [];
      bookmarks = items.filter((b) => b.type === 'bookmark');
      if (recursive) {
        for (const f of items.filter((b) => b.type === 'folder')) {
          try {
            const sub = await GG.api.bookmarks.getChildren(f.id);
            bookmarks = bookmarks.concat((sub || []).filter((b) => b.type === 'bookmark'));
          } catch (e) {}
        }
      }
    }
    if (tileRenders.get(card) !== version || !card.isConnected) return;
    const body = card.querySelector('.card-body');
    body.innerHTML = '';
    const tpl = $('#bookmarkTileTpl');
    bookmarks.forEach((bm) => {
      const tile = tpl.content.cloneNode(true).querySelector('.tile');
      const icon = tile.querySelector('.tile-icon');
      icon.dataset.title = bm.title || bm.url;
      // icon: 依次尝试多个在线来源，全部失败则显示首字母
      GG.renderFavicon(icon, bm.url, bm.title, (state.settings && state.settings.faviconSource) || GG.DEFAULTS.faviconSource);
      tile.querySelector('.tile-title').textContent = bm.title || (function () { try { return new URL(bm.url).host; } catch (e) { return bm.url; } })();
      tile.querySelector('.tile-desc').textContent = hostOf(bm.url);
      tile.dataset.url = bm.url;
      tile.dataset.bookmarkId = bm.id;
      tile.dataset.title = bm.title || bm.url;

      tile.addEventListener('click', (e) => {
        if (e.target.closest('.tile-more')) return;
        // Ctrl/Cmd + 左键：后台打开，停留在本页
        if (e.ctrlKey || e.metaKey) { GG.api.tabs.create({ url: bm.url, active: false }); return; }
        if (state.settings && state.settings.openInPlace) { GG.api.tabs.update({ url: bm.url }); return; }
        GG.api.tabs.create({ url: bm.url });
      });
      // 中键：后台打开
      tile.addEventListener('auxclick', (e) => {
        if (e.button !== 1 || e.target.closest('.tile-more')) return;
        e.preventDefault();
        GG.api.tabs.create({ url: bm.url, active: false });
      });

      tile.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openTileMenu(e.clientX, e.clientY, tile, bm, card);
      });

      body.appendChild(tile);
    });
    // shortcut & empty note
    if (!bookmarks.length) {
      const li = document.createElement('li');
      li.className = 'tile-empty';
      li.textContent = GG.CardBookmarks.isSelection(app) ? '还没有可显示的书签' : '这个文件夹是空的';
      if (GG.CardBookmarks.isSelection(app)) {
        const choose = document.createElement('button');
        choose.className = 'btn';
        choose.textContent = '选择要显示的书签';
        choose.addEventListener('click', () => openPicker(card, app));
        li.appendChild(choose);
      }
      body.appendChild(li);
    }
    if (GG.CardBookmarks.isSelection(app) && (app.bookmarkRefs || []).length > bookmarks.length) {
      const note = document.createElement('li');
      note.className = 'tile-empty';
      note.textContent = '部分书签已删除或尚未匹配，可在卡片设置中重新选择。';
      body.appendChild(note);
    }
    // tiles 渲染完成后重算紧凑模式：此时 tile 数量已正确，
    // 否则 buildCardEl 里同步调用 applyCompact 时 tiles 尚未加载，会误判。
    applyCompact(card, app);
    applyExclusions(card, app);
  }

  // 判断 childId 是否位于 ancestorId 的子树内（用于 recursive 卡片）
  async function isFolderInTree(childId, ancestorId) {
    if (childId === ancestorId) return true;
    try {
      const tree = await GG.api.bookmarks.getSubTree(ancestorId);
      const root = tree && tree[0];
      if (!root) return false;
      let found = false;
      (function walk(n) {
        (n.children || []).forEach((c) => {
          if (c.id === childId) found = true;
          else walk(c);
        });
      })(root);
      return found;
    } catch (e) {
      return false;
    }
  }

  const changedFolders = new Set();
  let folderRefreshTimer = null;
  function refreshCardsForFolder(folderId) {
    if (folderId) changedFolders.add(folderId);
    if (folderRefreshTimer !== null) return;
    folderRefreshTimer = setTimeout(async () => {
      folderRefreshTimer = null;
      const folders = new Set(changedFolders);
      changedFolders.clear();
      const selectionIndex = selectionIndexForRender();
      await Promise.all(state.apps.map(async app => {
        const card = grid.querySelector('.card[data-app-id="' + CSS.escape(app.id) + '"]');
        if (!card) return;
        let affected = GG.CardBookmarks.isSelection(app) || folders.has(app.folderId);
        if (!affected && app.recursive && app.folderId) {
          for (const folder of folders) {
            if (await isFolderInTree(folder, app.folderId)) { affected = true; break; }
          }
        }
        if (affected) await buildTiles(card, app.folderId, app.recursive, app, selectionIndex);
      }));
    }, 16);
  }

  function hostOf(url) {
    try { return new URL(url).hostname; } catch (e) { return ''; }
  }

  function openMenu(menu, anchor) {
    document.querySelectorAll('.card-menu.open').forEach((m) => {
      m.classList.remove('open');
      m.closest('.card')?.classList.remove('menu-open');
    });
    // Decide whether to open to the left (when the card sits near the right edge)
    menu.classList.remove('left');
    menu.classList.add('open');
    menu.closest('.card')?.classList.add('menu-open');
    const rect = menu.getBoundingClientRect();
    if (rect.right > window.innerWidth - 8) menu.classList.add('left');
    else menu.classList.remove('left');
    const close = (e) => {
      if (!menu.contains(e.target) && e.target !== anchor) {
        menu.classList.remove('open');
        menu.closest('.card')?.classList.remove('menu-open');
      }
      document.removeEventListener('click', close);
    };
    setTimeout(() => document.addEventListener('click', close), 0);
  }

  function openTileMenu(x, y, tile, bm, card) {
    closeTileMenu();
    const menu = document.createElement('div');
    menu.className = 'menu glass tile-ctx';
    const add = (label, ic, handler, danger) => {
      const b = document.createElement('button');
      b.className = 'menu-item' + (danger ? ' danger' : '');
      b.innerHTML = GG.icon(ic) + '<span></span>';
      b.querySelector('span').textContent = label;
      b.addEventListener('click', () => { closeTileMenu(); handler(); });
      menu.appendChild(b);
    };
    add('打开', 'external', () => GG.api.tabs.create({ url: bm.url }));
    add('复制链接', 'copy', () => navigator.clipboard.writeText(bm.url).then(() => GG.toast.show('已复制链接', 'success')));
    add('编辑书签', 'settings', () => editBookmark(bm, tile));
    add('置顶到快速访问', 'target', () => { addPin(bm.url, bm.title); GG.toast.show('已添加到置顶', 'success'); });
    add('移出卡片', 'backspace', () => removeTile(tile, bm, card));
    add('删除浏览器书签', 'trash', () => deleteBookmark(tile, bm, card), true);
    document.body.appendChild(menu);
    tileMenuEl = menu;
    menu.style.left = Math.min(x, window.innerWidth - menu.offsetWidth - 8) + 'px';
    menu.style.top = Math.min(y, window.innerHeight - menu.offsetHeight - 8) + 'px';
  }

  let tileMenuEl = null;
  function closeTileMenu() {
    if (tileMenuEl) { tileMenuEl.remove(); tileMenuEl = null; }
  }

  function removeTile(tile, bm, card) {
    tile.remove();
    const app = state.apps.find((a) => a.id === card.dataset.appId);
    if (app) {
      if (GG.CardBookmarks.isSelection(app)) {
        app.bookmarkRefs = (app.bookmarkRefs || []).filter((ref) => ref.id !== bm.id);
        persist().then(renderCards);
        GG.toast.show('已移出卡片，浏览器书签保留', 'success');
        return;
      }
      ensureExclusions(app, bm.url);
      GG.toast.show('已隐藏此书签', 'success');
    }
  }

  function ensureExclusions(app, url) {
    app.excluded = app.excluded || [];
    if (!app.excluded.includes(url)) {
      app.excluded.push(url);
      persist();
    }
  }

  function deleteBookmark(tile, bm, card) {
    if (!confirm(`确定从浏览器中删除书签“${bm.title || bm.url}”？所有卡片都会失去对它的引用。`)) return;
    GG.api.bookmarks.remove(bm.id).then(() => {
      tile.remove();
      pushUndo({ type: 'restoreBookmark', bookmarkId: bm.id, parentId: bm.parentId });
      GG.toast.show('已删除', 'success');
    }, () => GG.toast.show('删除失败', 'error'));
  }

  // 编辑书签（名称/链接），通过可复用浮动窗口
  function editBookmark(bm, tile) {
    if (!GG.bookmarkEditor) return;
    GG.bookmarkEditor.open({
      title: bm.title,
      url: bm.url,
      onSave: async (data) => {
        const changes = {};
        if (data.title && data.title !== bm.title) changes.title = data.title;
        if (data.url && data.url !== bm.url) changes.url = data.url;
        if (!Object.keys(changes).length) return;
        try {
          await GG.api.bookmarks.update(bm.id, changes);
          // 更新本地显示
          bm.title = data.title || bm.title;
          bm.url = data.url || bm.url;
          if (tile) {
            tile.querySelector('.tile-title').textContent = bm.title || (function () { try { return new URL(bm.url).host; } catch (e) { return bm.url; } })();
            tile.querySelector('.tile-desc').textContent = hostOf(bm.url);
            tile.dataset.url = bm.url;
            tile.dataset.title = bm.title || bm.url;
            const icon = tile.querySelector('.tile-icon');
            GG.renderFavicon(icon, bm.url, bm.title, (state.settings && state.settings.faviconSource) || GG.DEFAULTS.faviconSource);
          }
          GG.toast.show('已更新书签', 'success');
        } catch (e) {
          GG.toast.show('更新失败：' + (e && e.message), 'error');
        }
      }
    });
  }

  // ---------- Card rendering ----------
  // 列数变化时调整卡片列位置：
  //  - 列数变多（如 3->5）：保持原列索引，新增列排在末尾留空。
  //  - 列数变少（如 5->3）：超出范围的卡片按比例映射到有效列，避免挤到同一列。
  function remapCols(cards, oldCols, newCols) {
    cards.forEach((app) => {
      if (typeof app.col !== 'number') return;
      if (newCols > oldCols) {
        // 列数变多：原列保留（col < oldCols 均有效），不做映射
        return;
      }
      // 列数变少：超范围卡片按比例映射
      let nc;
      if (oldCols <= 1) {
        nc = 0;
      } else {
        nc = Math.round(app.col * (newCols - 1) / (oldCols - 1));
      }
      app.col = Math.max(0, Math.min(nc, newCols - 1));
    });
  }
  // Each app may carry an explicit `col` (column index) so the user can freely
  // place cards into any column. When the column count changes or `col` is
  // missing/out-of-range, we re-balance by keeping existing assignments and
  // appending overflow cards to the emptiest column.
  function assignColumns(cards, cols) {
    // clamp/normalize existing col values; returns true if any col changed
    const buckets = Array.from({ length: cols }, () => []);
    let dirty = false;
    cards.forEach((app) => {
      let c = (typeof app.col === 'number') ? app.col : -1;
      if (c < 0 || c >= cols) c = -1;
      if (c === -1) {
        // place into the shortest column (keeps two-card same-column possible)
        let minIdx = 0;
        for (let i = 1; i < cols; i++) if (buckets[i].length < buckets[minIdx].length) minIdx = i;
        c = minIdx;
      }
      if (app.col !== c) { app.col = c; dirty = true; }
      buckets[c].push(app);
    });
    // sort each column by the global cardOrder
    const orderMap = new Map(cardOrder.map((o, i) => [o.appId, i]));
    buckets.forEach((list) => {
      list.sort((a, b) => {
        const ia = orderMap.has(a.id) ? orderMap.get(a.id) : Infinity;
        const ib = orderMap.has(b.id) ? orderMap.get(b.id) : Infinity;
        return ia === ib ? a.title.localeCompare(b.title, 'zh') : ia - ib;
      });
    });
    return { buckets, dirty };
  }

  function renderCards() {
    const cards = reorderCards();
    grid.classList.toggle('card-drag-active', !!cardDrag);
    // 原拖拽节点必须一直留在 DOM 中，切换分类时将其整列暂存到屏幕外。
    Array.from(grid.children).forEach((child) => {
      if (cardDrag && child.contains(cardDrag.source)) {
        child.classList.add('card-drag-origin');
        child.setAttribute('aria-hidden', 'true');
      } else child.remove();
    });
    const tpl = $('#cardTpl');
    const cols = computedColumnCount();
    // 列数变化时，按比例重映射卡片列位置，避免卡片被重新分配到同一列导致布局大变
    if (lastCols !== null && lastCols !== cols && cols > 0) {
      remapCols(cards, lastCols, cols);
    }
    lastCols = cols;
    const { buckets, dirty } = assignColumns(cards, cols);
    // build column wrappers
    const colEls = [];
    for (let i = 0; i < cols; i++) {
      const c = document.createElement('div');
      c.className = 'grid-col';
      c.dataset.col = i;
      colEls.push(c);
      grid.appendChild(c);
    }
    const selectionIndex = selectionIndexForRender();
    // place each card into its assigned column
    buckets.forEach((list, colIdx) => {
      list.forEach((app) => {
        const card = buildCardEl(app, tpl, selectionIndex);
        if (cardDrag?.appId === app.id) card.classList.add('dragging');
        colEls[colIdx].appendChild(card);
      });
      // flexible filler so the column always has droppable empty space
      // (reaching the bottom of the grid), not just the 18px gaps.
      const fill = document.createElement('div');
      fill.className = 'col-fill';
      colEls[colIdx].appendChild(fill);
    });
    if (cards.length) grid.dataset.empty = 'false'; else grid.dataset.empty = 'true';
    // 保留空分类的列容器，另外显示新建引导；拖拽时隐藏引导以露出所有落点。
    if (!cards.length) {
      const empty = document.createElement('div');
      empty.className = 'grid-empty';
      const btn = document.createElement('button');
      btn.className = 'empty-add-btn';
      btn.innerHTML = GG.icon('addCard');
      btn.dataset.tip = '创建新卡片';
      btn.addEventListener('click', () => createBlankCard());
      const p = document.createElement('p');
      p.textContent = '还没有卡片';
      const sub = document.createElement('p');
      sub.className = 'sub';
      sub.innerHTML = cardDrag
        ? '拖到任意列并松开，将卡片移入这个分类。'
        : '在空白处<strong>右键</strong>，或点击右上角<strong>“卡片添加”</strong>，设置要显示的文件夹或书签。';
      empty.append(btn, p, sub);
      grid.appendChild(empty);
    }
    updateHScroll();
    // persist normalized col assignments asynchronously (avoid feedback loop)
    if (dirty && !cardDrag) persist();
  }

  function buildCardEl(app, tpl, selectionIndex) {
    const card = tpl.content.cloneNode(true).querySelector('.card');
    card.dataset.appId = app.id;
    card.dataset.folderId = app.folderId;
    card.dataset.sourceMode = GG.CardBookmarks.isSelection(app) ? 'selection' : 'folder';
    card.dataset.recursive = app.recursive ? '1' : '0';
    card.querySelector('.card-title').textContent = app.title;
    const titleEl = card.querySelector('.card-title');
    titleEl.dataset.tip = '双击重命名';
    titleEl.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      editCardTitle(card, app, titleEl);
    });
    const body = card.querySelector('.card-body');
    body.dataset.appId = app.id;
    const fit = app.fitMode === 'auto';
    if (fit) body.dataset.fit = 'auto';
    else if (app.bodyH) body.style.setProperty('--card-body-h', app.bodyH + 'px');
    setupCardMenu(card, app);
    setupCardDrag(card, app);
    if (!app.folderId && !GG.CardBookmarks.isSelection(app)) {
      card.classList.add('unconfigured');
      const body = card.querySelector('.card-body');
      body.innerHTML = '';
      const ph = document.createElement('button');
      ph.className = 'card-set-folder';
      ph.innerHTML = GG.icon('panelSide') + '<span>设置要显示的书签</span>';
      ph.addEventListener('click', (e) => { e.stopPropagation(); openPicker(card, app); });
      body.appendChild(ph);
    } else {
      buildTiles(card, app.folderId, app.recursive, app, selectionIndex);
      applyExclusions(card, app);
    }
    setupCardResize(card, app);
    const fitBtn = card.querySelector('.card-fit');
    const syncFitBtn = () => {
      const auto = app.fitMode === 'auto';
      fitBtn.innerHTML = GG.icon(auto ? 'heightAuto' : 'heightAutoOff');
      fitBtn.dataset.tip = auto ? '适应高度：开（点击固定高度）' : '适应高度：关（点击自动适应）';
      fitBtn.classList.toggle('active', auto);
    };
    syncFitBtn();
    fitBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      app.fitMode = app.fitMode === 'auto' ? 'fixed' : 'auto';
      const body = card.querySelector('.card-body');
      if (app.fitMode === 'auto') {
        delete app.bodyH;
        body.dataset.fit = 'auto';
        body.style.removeProperty('--card-body-h');
      } else {
        app.bodyH = Math.round(body.scrollHeight);
        body.dataset.fit = '';
        body.style.setProperty('--card-body-h', app.bodyH + 'px');
      }
      syncFitBtn();
      applyCompact(card, app);
      persist();
    });
    const compactBtn = card.querySelector('.card-compact');
    const syncCompactBtnCard = () => {
      const ic = app.compact === true ? 'compactOn' : (app.compact === false ? 'compactOff' : 'compactAuto');
      const title = app.compact === true ? '当前紧凑模式：固定开启（点击关闭/自动）'
        : (app.compact === false ? '当前紧凑模式：固定关闭（点击恢复自动）' : '当前紧凑模式：自动模式（点击全部开启）');
      compactBtn.innerHTML = GG.icon(ic);
      compactBtn.dataset.tip = title;
      compactBtn.classList.toggle('active', app.compact !== false);
    };
    syncCompactBtnCard();
    compactBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      app.compact = app.compact === undefined ? true : (app.compact ? false : undefined);
      applyCompact(card, app);
      syncCompactBtnCard();
      persist();
    });
    applyCompact(card, app);
    return card;
  }

  function applyExclusions(card, app) {
    if (!app.excluded || !app.excluded.length) return;
    const body = card.querySelector('.card-body');
    app.excluded.forEach((url) => {
      const t = body.querySelector(`.tile[data-url="${CSS.escape(url)}"]`);
      if (t) t.remove();
    });
  }

  function editCardTitle(card, app, titleEl) {
    if (titleEl.querySelector('input')) return;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'card-title-edit';
    input.value = app.title;
    titleEl.textContent = '';
    titleEl.appendChild(input);
    input.focus();
    input.select();
    const finish = (save) => {
      if (save && input.value.trim() && input.value.trim() !== app.title) {
        const newTitle = input.value.trim();
        app.title = newTitle;
        persist();
        if (app.folderId) GG.api.bookmarks.update(app.folderId, { title: newTitle }).catch(() => {});
      }
      titleEl.textContent = app.title;
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('click', (e) => e.stopPropagation());
  }

  // Compact mode: when a card's body is short, tiles collapse to a single row
  // (title + domain on one line) with a smaller icon.
  // app.compact: undefined = auto-detect, true/false = per-card user override.
  // The global "compact mode" menu writes the same value into every card's
  // app.compact, so each card can still be overridden individually later.
  function resolveCompact(app) {
    return app.compact; // may be undefined -> caller handles auto-detect
  }
  function applyCompact(card, app) {
    const verbosePerTile = 44;
    let compact = resolveCompact(app);
    if (compact === undefined) {
      const body = card.querySelector('.card-body');
      const tileCount = body.querySelectorAll('.tile').length || 1;
      const bodyH = app.fitMode === 'auto'
        ? Math.max(body.scrollHeight, body.clientHeight)
        : (app.bodyH || body.clientHeight);
      compact = (bodyH / tileCount) < verbosePerTile && bodyH > 0;
    }
    card.classList.toggle('compact', !!compact);
  }

  // Live recompute during resize; only reflects DOM, does not persist pref.
  function recomputeCompact(card, app) {
    if (app.compact !== undefined) {
      card.classList.toggle('compact', !!app.compact);
      return;
    }
    const verbosePerTile = 44;
    const body = card.querySelector('.card-body');
    const tileCount = body.querySelectorAll('.tile').length || 1;
    const bodyH = app.fitMode === 'auto' ? body.scrollHeight : (app.bodyH || body.clientHeight);
    const compact = (bodyH / tileCount) < verbosePerTile && bodyH > 0;
    card.classList.toggle('compact', !!compact);
  }

  // ---------- Card resize (corner drag, vertical only) ----------
  // Vertical drag -> this card's body height.
  // Column width is controlled globally in settings.
  function setupCardResize(card, app) {
    const handle = card.querySelector('.card-resize');
    // 同步卡片上的「自适应高度」按钮图标状态（拖动后 fitMode 变为 fixed）
    const updateFitBtn = () => {
      const fitBtn = card.querySelector('.card-fit');
      if (!fitBtn) return;
      const auto = app.fitMode === 'auto';
      fitBtn.innerHTML = GG.icon(auto ? 'heightAuto' : 'heightAutoOff');
      fitBtn.dataset.tip = auto ? '适应高度：开（点击固定高度）' : '适应高度：关（点击自动适应）';
      fitBtn.classList.toggle('active', auto);
    };
    // vertical-only cursor is handled via CSS
    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startY = e.clientY;
      // fitMode 为 undefined（如新建空白卡片）时按自适应高度处理，
      // 否则会误用 app.bodyH||360 导致起始高度错误（首次拖动跳变）。
      const startH = (app.fitMode === 'auto' || app.fitMode === undefined)
        ? Math.max(card.querySelector('.card-body').offsetHeight, card.querySelector('.card-body').scrollHeight)
        : (app.bodyH || 360);
      let moved = false;
      app.fitMode = 'fixed';
      updateFitBtn();

      const onMove = (ev) => {
        moved = true;
        const dy = ev.clientY - startY;
        const newH = Math.max(120, Math.round(startH + dy));
        app.bodyH = newH;
        const body = card.querySelector('.card-body');
        body.style.setProperty('--card-body-h', newH + 'px');
        body.dataset.fit = '';
        recomputeCompact(card, app);
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        if (moved) {
          // 仅保存高度/紧凑状态，不触发全量重渲染（onChanged 会跳过）
          suppressCardRender = true;
          persist().then(() => { suppressCardRender = false; recomputeCompact(card, app); updateFitBtn(); });
        }
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  }

  // Number of columns (fixed, from settings / live CSS var)
  function computedColumnCount() {
    // 优先读实时 CSS 变量（设置面板预览会更新它），保证与 grid 实际列数一致
    let c = document.documentElement.style.getPropertyValue('--card-cols');
    if (!c) c = state.settings.cardCols;
    return Math.max(1, Math.min(Number(c) || 3, 8));
  }

  // Set every card to auto-fit (height expands to show all children).
  // Preserve each card's explicit compact preference; auto-detected (undefined)
  // values will recompute against the new full height during render.
  function fitAllCards() {
    state.apps.forEach((a) => {
      if (a.categoryId === state.activeCategory) {
        a.fitMode = 'auto';
      }
    });
    persist();
    renderCards();
    GG.toast.show('已按子项数量调整所有卡片高度', 'success');
  }

  // Global "view" menu: batch-set compact mode / fit mode on every card.
  // Writing directly into each app.compact / app.fitMode means a card can
  // still be overridden individually from its own card menu afterwards.
  function syncViewBtn() {
    const btn = $('#btnView');
    if (!btn) return;
    const mode = globalCompact();
    // const ic = mode === 'on' ? 'compactOn' : (mode === 'off' ? 'compactOff' : 'compactAuto');
    // btn.innerHTML = GG.icon(ic);
    btn.innerHTML = GG.icon('sizeSet');
    btn.dataset.tip = '显示设置：紧凑模式与卡片高度';
  }
  // Derive the current global compact state from existing cards.
  function globalCompact() {
    const on = state.apps.filter((a) => a.compact === true).length;
    const off = state.apps.filter((a) => a.compact === false).length;
    const auto = state.apps.filter((a) => a.compact === undefined).length;
    const total = state.apps.length || 1;
    if (on === total) return 'on';
    if (off === total) return 'off';
    if (auto === total) return 'auto';
    return 'mixed';
  }
  function globalFit() {
    const auto = state.apps.filter((a) => a.fitMode === 'auto').length;
    const fixed = state.apps.filter((a) => a.fitMode !== 'auto').length;
    const total = state.apps.length || 1;
    if (auto === total) return 'auto';
    if (fixed === total) return 'fixed';
    return 'mixed';
  }
  function applyGlobalCompact(val) {
    // val: 'auto' | 'on' | 'off'  -> undefined | true | false
    const v = val === 'on' ? true : (val === 'off' ? false : undefined);
    state.apps.forEach((a) => { a.compact = v; });
    persist(); renderCards();
    const label = val === 'on' ? '已设置所有卡片为紧凑开启' : (val === 'off' ? '已设置所有卡片为紧凑关闭' : '已恢复所有卡片为紧凑自动');
    GG.toast.show(label, 'success');
  }
  function applyGlobalFit(val) {
    state.apps.forEach((a) => { a.fitMode = val === 'auto' ? 'auto' : 'fixed'; });
    persist(); renderCards();
    GG.toast.show(val === 'auto' ? '已设置所有卡片为自适应高度' : '已设置所有卡片为固定高度', 'success');
  }
  function syncViewMenu() {
    const menu = $('#viewMenu');
    if (!menu) return;
    const c = globalCompact();
    const f = globalFit();
    menu.querySelectorAll('[data-view="compact"]').forEach((b) => {
      b.classList.toggle('selected', b.dataset.val === c);
    });
    menu.querySelectorAll('[data-view="fit"]').forEach((b) => {
      b.classList.toggle('selected', b.dataset.val === f);
    });
  }
  // 书签导入文件夹：下拉填充 + 选择/清除时即时保存到 storage
  async function wireImportFolder() {
    const sel = document.getElementById('importFolderSelect');
    if (!sel) return;
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '（每次导入时手动选择）';
    sel.appendChild(placeholder);

    try {
      const tree = await GG.api.bookmarks.getTree();
      const roots = (tree[0] && tree[0].children) || [];
      (function walk(nodes, depth) {
        for (const n of nodes) {
          if (n.type === 'folder') {
            const opt = document.createElement('option');
            opt.value = n.id;
            opt.textContent = '　'.repeat(depth) + n.title;
            sel.appendChild(opt);
            if (n.children) walk(n.children, depth + 1);
          }
        }
      })(roots, 0);
    } catch (e) { /* ignore */ }

    const saved = await GG.api.storage.get('settings');
    sel.value = (saved.settings && saved.settings.bookmarkImportFolder) || '';

    sel.addEventListener('change', () => {
      const folder = sel.value || '';
      editSetting('bookmarkImportFolder', folder);
      saveSettingsPreservingSyncMeta();
      GG.toast.show(folder ? '已记住书签导入文件夹' : '已清除默认导入文件夹', folder ? 'success' : 'info');
    });
    const clearBtn = document.getElementById('btnClearImportFolder');
    if (clearBtn) clearBtn.addEventListener('click', () => {
      sel.value = '';
      editSetting('bookmarkImportFolder', '');
      saveSettingsPreservingSyncMeta();
      GG.toast.show('已清除默认导入文件夹', 'info');
    });
  }

  function wireViewMenu() {
    const btn = $('#btnView');
    const menu = $('#viewMenu');
    if (!btn || !menu) return;
    btn.innerHTML = GG.icon('compactAuto');
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = menu.classList.contains('open');
      document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open'));
      if (!open) { syncViewMenu(); menu.classList.add('open'); }
    });
    menu.addEventListener('click', (e) => {
      const item = e.target.closest('.menu-item');
      if (!item) return;
      if (item.dataset.view === 'compact') applyGlobalCompact(item.dataset.val);
      else if (item.dataset.view === 'fit') applyGlobalFit(item.dataset.val);
      syncViewMenu();
    });
    document.addEventListener('click', (e) => { if (!e.target.closest('.view-menu-wrap')) menu.classList.remove('open'); });
  }

  function setupCardMenu(card, app) {
    const more = card.querySelector('.card-more');
    const menu = card.querySelector('.card-menu');
    menu.innerHTML = '';
    const add = (label, ic, handler, danger, title) => {
      const b = document.createElement('button');
      b.className = 'menu-item' + (danger ? ' danger' : '');
      b.innerHTML = GG.icon(ic) + '<span></span>';
      b.querySelector('span').textContent = label;
      if (title) b.title = title;
      b.addEventListener('click', () => { menu.classList.remove('open'); menu.closest('.card')?.classList.remove('menu-open'); handler(); });
      menu.appendChild(b);
    };
    add('设置要显示的书签', 'folder', () => openPicker(card, app));
    if (!GG.CardBookmarks.isSelection(app)) add('包含子文件夹', 'selectSon', () => { app.recursive = !app.recursive; persist(); renderCards(); });
    add('重命名', 'rename', () => { const n = prompt('卡片名称：', app.title); if (n && n.trim() && n.trim() !== app.title) { const t = n.trim(); app.title = t; persist(); if (app.folderId) GG.api.bookmarks.update(app.folderId, { title: t }).catch(() => {}); renderAll(); } });
    add('删除卡片', 'trash', () => removeCard(app), true);
    more.innerHTML = GG.icon('settings');
    more.addEventListener('click', (e) => { e.stopPropagation(); openMenu(menu, more); });
  }

  function removeCard(app, push = true) {
    if (push && state.apps.includes(app)) pushUndo({ type: 'addCard', app });
    state.apps = state.apps.filter((a) => a.id !== app.id);
    cardOrder = cardOrder.filter((o) => o.appId !== app.id);
    persist().then(renderAll);
  }

  // ---------- Card header drag (reorder + free column placement) ----------
  // Cards are dragged via their header grip. They can be dropped:
  //   - before/after another card (decided by pointer position within target)
  //   - into an empty column (drop zone rendered at column bottoms)
  // The dragged card's `col` is set to the target column so it stays there.
  const CARD_MIME = 'application/x-gg-card';
  const CATEGORY_DRAG_DELAY = 450;
  let cardDrag = null;
  let categoryDragTimer = null;
  let categoryDragTarget = null;

  function clearCategoryDragHover() {
    clearTimeout(categoryDragTimer);
    categoryDragTimer = null;
    categoryDragTarget = null;
    catsBar.querySelectorAll('.drag-hover').forEach((button) => button.classList.remove('drag-hover'));
  }

  function previewDragCategory(id) {
    if (!cardDrag || id === state.activeCategory) return;
    categoryOrders[state.activeCategory] = cardOrder.slice();
    state.activeCategory = id;
    cardOrder = (categoryOrders[id] || []).slice();
    // 不重建分类按钮，以免鼠标仍悬停时反复触发 dragleave/dragenter。
    catsBar.querySelectorAll('.cat[data-id]').forEach((button) => {
      button.classList.toggle('active', button.dataset.id === id);
    });
    renderCards();
  }

  function setupCategoryCardDrop(button, id) {
    const hoverCategory = (event) => {
      if (!cardDrag || !event.dataTransfer.types.includes(CARD_MIME)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      if (categoryDragTarget === id) return;
      clearCategoryDragHover();
      categoryDragTarget = id;
      button.classList.add('drag-hover');
      if (id !== state.activeCategory) {
        categoryDragTimer = setTimeout(() => previewDragCategory(id), CATEGORY_DRAG_DELAY);
      }
    };
    button.addEventListener('dragenter', hoverCategory);
    button.addEventListener('dragover', hoverCategory);
    button.addEventListener('dragleave', (event) => {
      if (categoryDragTarget === id && !button.contains(event.relatedTarget)) clearCategoryDragHover();
    });
    button.addEventListener('drop', (event) => {
      if (!cardDrag || !event.dataTransfer.types.includes(CARD_MIME)) return;
      event.preventDefault();
      event.stopPropagation();
      const appId = cardDrag.appId;
      const app = state.apps.find((item) => item.id === appId);
      clearCategoryDragHover();
      previewDragCategory(id);
      moveCardTo(appId, app?.col || 0, null, false);
    });
  }

  function finishCardDrag() {
    if (!cardDrag) return;
    const { originCategory, committed } = cardDrag;
    clearCategoryDragHover();
    cardDrag = null;
    grid.querySelectorAll('.card-drag-origin').forEach((column) => column.remove());
    if (!committed) {
      state.activeCategory = originCategory;
      cardOrder = (categoryOrders[originCategory] || []).slice();
    }
    renderCats();
    renderCards();
  }

  function setupCardDrag(card, app) {
    const handle = card.querySelector('.card-drag');
    handle.addEventListener('dragstart', (e) => {
      clearCategoryDragHover();
      categoryOrders[state.activeCategory] = cardOrder.slice();
      cardDrag = { appId: app.id, source: card, originCategory: state.activeCategory, committed: false };
      e.dataTransfer.setData(CARD_MIME, app.id);
      e.dataTransfer.setData('text/plain', app.id); // fallback for some Firefox configurations
      e.dataTransfer.effectAllowed = 'move';
      card.classList.add('dragging');
    });
    handle.addEventListener('dragend', () => {
      finishCardDrag();
      card.classList.remove('dragging');
      document.querySelectorAll('.card.drop-target').forEach((c) => c.classList.remove('drop-target'));
      document.querySelectorAll('.grid-col.col-drop').forEach((c) => c.classList.remove('col-drop'));
    });
    card.addEventListener('dragover', (e) => {
      if (!e.dataTransfer.types.includes(CARD_MIME)) return;
      if (e.target.closest('.card-drag') === handle) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      card.classList.add('drop-target');
      // visual cue: top half = insert before, bottom half = insert after
      const r = card.getBoundingClientRect();
      const before = (e.clientY - r.top) < r.height / 2;
      card.dataset.dropPos = before ? 'before' : 'after';
    });
    card.addEventListener('dragleave', (e) => {
      if (!card.contains(e.relatedTarget)) {
        card.classList.remove('drop-target');
        delete card.dataset.dropPos;
      }
    });
    card.addEventListener('drop', (e) => {
      if (!e.dataTransfer.types.includes(CARD_MIME)) return;
      e.preventDefault();
      e.stopPropagation();
      card.classList.remove('drop-target');
      const draggedId = e.dataTransfer.getData(CARD_MIME) || e.dataTransfer.getData('text/plain');
      if (!draggedId || draggedId === app.id) { delete card.dataset.dropPos; return; }
      const before = card.dataset.dropPos === 'before';
      delete card.dataset.dropPos;
      moveCardTo(draggedId, app.col, app.id, before);
    });
  }

  // Move a card into `col` at a position relative to `anchorId` (or end of col
  // when anchorId is null). Updates both the per-app `col` and the linear
  // `cardOrder` so the within-column order is preserved across renders.
  function moveCardTo(draggedId, col, anchorId, before) {
    const draggedApp = state.apps.find((a) => a.id === draggedId);
    if (!draggedApp) return;
    clearCategoryDragHover();
    // 在修改前记录两个分类的顺序，让跨分类移动也能正确撤销。
    pushUndo({ type: 'reorder', appId: draggedId });
    if (draggedApp.categoryId !== state.activeCategory) {
      const sourceId = draggedApp.categoryId;
      categoryOrders[sourceId] = (categoryOrders[sourceId] || []).filter((item) => item.appId !== draggedId);
      draggedApp.categoryId = state.activeCategory;
    }
    if (cardDrag) cardDrag.committed = true;
    // 2) rebuild cardOrder so that, within `col`, the dragged card sits in the
    //    right place. Strategy: build per-column ordered lists from current
    //    cardOrder + apps, then re-insert dragged at desired spot, then
    //    flatten back to a new cardOrder.
    const cols = computedColumnCount();
    const safeCol = Math.max(0, Math.min(col, cols - 1));
    draggedApp.col = safeCol;
    // gather all active apps grouped by their col (in current cardOrder order)
    const active = activeCards();
    const orderMap = new Map(cardOrder.map((o, i) => [o.appId, i]));
    active.sort((a, b) => {
      const ia = orderMap.has(a.id) ? orderMap.get(a.id) : Infinity;
      const ib = orderMap.has(b.id) ? orderMap.get(b.id) : Infinity;
      return ia === ib ? a.title.localeCompare(b.title, 'zh') : ia - ib;
    });
    const buckets = Array.from({ length: cols }, () => []);
    active.forEach((a) => {
      let c = (typeof a.col === 'number') ? a.col : 0;
      if (c < 0 || c >= cols) c = 0;
      buckets[c].push(a);
    });
    // remove dragged from its (possibly old) bucket
    for (const list of buckets) {
      const i = list.findIndex((a) => a.id === draggedId);
      if (i !== -1) { list.splice(i, 1); break; }
    }
    // insert into target bucket
    const target = buckets[safeCol];
    if (!anchorId) {
      target.push(draggedApp);
    } else {
      const idx = target.findIndex((a) => a.id === anchorId);
      if (idx === -1) target.push(draggedApp);
      else target.splice(before ? idx : idx + 1, 0, draggedApp);
    }
    // flatten: column-major order so future renders keep this layout
    const newOrder = [];
    buckets.forEach((list) => list.forEach((a) => newOrder.push({ appId: a.id })));
    cardOrder = newOrder;
    categoryOrders[state.activeCategory] = cardOrder.slice();
    persist().then(renderCards);
  }

  // Allow dropping anywhere inside a column. The whole column highlights as a
  // drop target (even when hovering over its cards) so the user gets clear
  // feedback and can release the mouse anywhere in the column's space.
  function enableColumnDrop() {
    grid.addEventListener('dragover', (e) => {
      if (!e.dataTransfer.types.includes(CARD_MIME)) return;
      const col = e.target.closest('.grid-col');
      if (!col) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      // highlight the column under the pointer; clear the others
      document.querySelectorAll('.grid-col.col-drop').forEach((c) => {
        if (c !== col) c.classList.remove('col-drop');
      });
      col.classList.add('col-drop');
    });
    grid.addEventListener('dragleave', (e) => {
      const col = e.target.closest('.grid-col');
      if (col && !col.contains(e.relatedTarget)) col.classList.remove('col-drop');
    });
    grid.addEventListener('drop', (e) => {
      if (!e.dataTransfer.types.includes(CARD_MIME)) return;
      const col = e.target.closest('.grid-col');
      if (!col) return;
      // When dropped onto a card, let the card's own handler manage the
      // before/after placement (it stops propagation). Otherwise, dropping in
      // the column's empty space moves the card to that column (appended).
      if (e.target.closest('.card')) return;
      e.preventDefault();
      e.stopPropagation();
      col.classList.remove('col-drop');
      const draggedId = e.dataTransfer.getData(CARD_MIME) || e.dataTransfer.getData('text/plain');
      if (!draggedId) return;
      const colIdx = Number(col.dataset.col);
      moveCardTo(draggedId, colIdx, null, false);
    });
  }

  // ---------- Tile drag (reorder within a card / move between cards) ----------
  let dragTile = null;   // the tile element being dragged
  let dragStartY = 0;    // 拖拽开始时的鼠标 Y，用于判断拖拽方向

  // 用「间隔中点」计算鼠标 my 应插入的位置，返回 { over, dropPos }
  // dropPos: 'before' 插到 over 前，'after' 插到 over 后。
  // tiles 需为已排除拖拽项的 DOM tile 数组（按 DOM 顺序）。
  // movingDown: 本次拖拽是否向下移动，用于修正“往下拖少一格”的偏差。
  function computeDropTarget(tiles, my, movingDown) {
    if (!tiles.length) return null;
    const rs = tiles.map((t) => t.getBoundingClientRect());
    // 最上方：插到第一个之前
    if (my < rs[0].top) return { over: tiles[0], dropPos: 'before' };
    // 最下方：插到最后一个之后
    if (my >= rs[rs.length - 1].bottom) return { over: tiles[tiles.length - 1], dropPos: 'after' };
    // 找鼠标所在的 tile 区域
    for (let i = 0; i < tiles.length - 1; i++) {
      const gapMid = (rs[i].bottom + rs[i + 1].top) / 2;
      if (my < gapMid) {
        // 往下拖：默认插到目标后（避免少一格）；只有鼠标在目标顶部极小区域才插到前。
        // 往上拖：鼠标在目标上半插到前，下半插到后。
        let before;
        if (movingDown) {
          before = (my - rs[i].top) < rs[i].height * 0.2;
        } else {
          before = my < rs[i].top + rs[i].height / 2;
        }
        return { over: tiles[i], dropPos: before ? 'before' : 'after' };
      }
    }
    // 兜底：最后一个之后
    return { over: tiles[tiles.length - 1], dropPos: 'after' };
  }

  function enableGridDrag() {
    grid.addEventListener('dragstart', (e) => {
      const tile = e.target.closest('.tile');
      // 非 tile 的拖拽（如卡片拖拽）不在这里处理，也不阻止
      if (!tile) return;
      // tile 本体不允许拖拽，只允许通过右侧手柄（.tile-more）拖动排序
      if (!e.target.closest('.tile-more')) { e.preventDefault(); return; }
      e.dataTransfer.setData('bookmark-id', tile.dataset.bookmarkId);
      e.dataTransfer.setData('from-card-id', tile.closest('.card').dataset.appId);
      e.dataTransfer.setData('from-folder', tile.closest('.card').dataset.folderId);
      e.dataTransfer.setData('text/plain', tile.dataset.url || '');
      e.dataTransfer.effectAllowed = 'copyMove';
      tile.classList.add('tile-dragging');
      dragTile = tile;
      dragStartY = e.clientY;
    });
    grid.addEventListener('dragend', (e) => {
      if (e.target.closest && e.target.closest('.tile')) e.target.closest('.tile').classList.remove('tile-dragging');
      dragTile = null;
      document.querySelectorAll('.card.drop-target').forEach((c) => c.classList.remove('drop-target'));
      document.querySelectorAll('.tile.tile-drop').forEach((t) => t.classList.remove('tile-drop'));
    });
    // Accept the first entry too, so a quick drag can be dropped immediately.
    const showTileDrop = (e) => {
      const card = e.target.closest('.card');
      if (!card || !e.dataTransfer.types.includes('bookmark-id')) return;
      e.preventDefault();
      const app = state.apps.find((item) => item.id === card.dataset.appId);
      e.dataTransfer.dropEffect = (GG.CardBookmarks.isSelection(app) || !app?.folderId) && dragTile?.closest('.card') !== card ? 'copy' : 'move';
      card.classList.add('drop-target');
      document.querySelectorAll('.tile.tile-drop').forEach((t) => t.classList.remove('tile-drop'));
      // 高亮：鼠标落在哪个 gap 就高亮到对应位置
      const tiles = Array.from(card.querySelectorAll('.tile')).filter((t) => t !== dragTile);
      const hit = computeDropTarget(tiles, e.clientY, e.clientY > dragStartY);
      if (hit) {
        hit.over.classList.add('tile-drop');
        hit.over.dataset.dropPos = hit.dropPos;
      }
    };
    grid.addEventListener('dragenter', showTileDrop);
    grid.addEventListener('dragover', showTileDrop);
    grid.addEventListener('dragleave', (e) => {
      const card = e.target.closest('.card');
      if (card && !card.contains(e.relatedTarget)) card.classList.remove('drop-target');
    });
    grid.addEventListener('drop', async (e) => {
      const card = e.target.closest('.card');
      if (!card) return;
      const bmId = e.dataTransfer.getData('bookmark-id');
      const bmUrl = e.dataTransfer.getData('text/plain');
      if (!bmId) return;
      e.preventDefault();
      e.stopPropagation();
      document.querySelectorAll('.tile.tile-drop').forEach((t) => t.classList.remove('tile-drop'));
      const srcCard = dragTile && dragTile.closest('.card');
      const targetApp = state.apps.find((app) => app.id === card.dataset.appId);
      const sourceApp = state.apps.find((app) => app.id === e.dataTransfer.getData('from-card-id'));
      if (!targetApp) return;
      if (GG.CardBookmarks.isSelection(targetApp) || !targetApp.folderId) {
        const tiles = Array.from(card.querySelectorAll('.tile')).filter((tile) => tile !== dragTile);
        const hit = computeDropTarget(tiles, e.clientY, e.clientY > dragStartY);
        try {
          const node = GG.CardBookmarks.flatten(await GG.api.bookmarks.getTree()).find((item) => item.id === bmId);
          if (!node) throw new Error('书签已不存在');
          pushUndo({ type: 'selectBookmark', appId: targetApp.id });
          Object.assign(targetApp, GG.CardBookmarks.place(targetApp, node, hit?.over.dataset.bookmarkId, hit?.dropPos === 'before'));
          if (targetApp.title === '新卡片') targetApp.title = '自选书签';
          await persist();
          renderCards();
          GG.toast.show(srcCard === card ? '已调整卡片内顺序' : '已添加到卡片，书签原位置保留', 'success');
        } catch (error) { GG.toast.show('添加失败：' + error.message, 'error'); }
        return;
      }
      if (sourceApp && GG.CardBookmarks.isSelection(sourceApp) && !confirm(`将此书签移动到“${targetApp.title}”？浏览器中的书签位置也会改变，自选卡片仍会保留此书签。`)) return;
      // reorder within the same card
      if (srcCard === card) {
        // 与 dragover 高亮使用完全一致的 computeDropTarget，保证所见即所得
        const tiles = Array.from(card.querySelectorAll('.tile')).filter((t) => t !== dragTile);
        const hit = computeDropTarget(tiles, e.clientY, e.clientY > dragStartY);
        let targetBmId = null;
        let insertBefore = false;
        if (hit) {
          targetBmId = hit.over.dataset.bookmarkId;
          insertBefore = hit.dropPos === 'before';
        }
        reorderBookmarkInCard(bmId, card.dataset.folderId, targetBmId, insertBefore);
        return;
      }
      // otherwise move the bookmark into the other card's folder
      moveBookmark(bmId, card.dataset.folderId, bmUrl, card);
    });
  }

  // Reorder a bookmark within its folder.
  // 直接构造目标完整顺序 clean（含文件夹项），再逆序 move 到各自目标 index，
  // 规避单次 move 的 index 语义歧义。
  async function reorderBookmarkInCard(bmId, folderId, targetBmId, insertBefore) {
    const children = await GG.api.bookmarks.getChildren(folderId).catch(() => null);
    if (!children) return;
    const order = children.map((c) => c.id);           // 当前完整顺序（含文件夹项）
    if (!order.includes(bmId)) return;
    // 移除自身
    const arr = order.filter((id) => id !== bmId);
    // 计算 bmId 的目标插入位置
    let targetIndex;
    if (targetBmId) {
      let t = arr.indexOf(targetBmId);
      if (t === -1) t = arr.length;
      targetIndex = insertBefore ? t : t + 1;
    } else {
      targetIndex = arr.length; // 拖到末尾
    }
    arr.splice(targetIndex, 0, bmId);
    const clean = arr;                                 // 目标完整顺序
    // 逆序 move：从最后一个到第一个，固定各自目标 index，保证最终顺序为 clean
    let changed = false;
    for (let i = clean.length - 1; i >= 0; i--) {
      if (clean[i] !== order[i]) {
        changed = true;
        await GG.api.bookmarks.move(clean[i], { parentId: folderId, index: i }).catch(() => {});
      }
    }
    if (changed) renderCards();
  }

  async function moveBookmark(bmId, targetFolderId, bmUrl, card) {
    const cur = await GG.api.bookmarks.get(bmId).catch(() => null);
    if (!cur || !cur[0]) return;
    const node = cur[0];
    const targetFolder = targetFolderId === 'undefined' ? null : targetFolderId;
    // if already in target, do nothing
    if (node.parentId === targetFolder) return;
    const prevParent = node.parentId;
    GG.api.bookmarks.move(bmId, { parentId: targetFolder }).then(() => {
      pushUndo({ type: 'moveBookmark', bookmarkId: bmId, toParent: targetFolder, fromParent: prevParent, url: node.url });
      GG.toast.show('书签已移动', 'success');
      renderCards();
    }, () => GG.toast.show('移动失败', 'error'));
  }

  // ---------- Folder picker ----------
  function openPicker(card, app, col) {
    currentPick = {
      card, app, mode: 'card', col: (typeof col === 'number' ? col : null),
      sourceMode: app && GG.CardBookmarks.isSelection(app) ? 'selection' : 'folder',
      selected: new Set((app?.bookmarkRefs || []).map((ref) => ref.id).filter(Boolean)),
      nodes: null
    };
    selectedFolderId = app?.folderId || null;
    $('#pickerTitle').textContent = '选择书签';
    $('#pickerSearch').value = '';
    setPickerMode(currentPick.sourceMode);
    buildTree();
    // 根据当前 app 的 recursive 状态初始化「包含子文件夹」复选框
    $('#pickerRecursive').checked = !!(app && app.recursive);
    $('#folderPickerWrap').classList.remove('hidden');
  }
  const pickerWrap = () => $('#folderPickerWrap');
  let currentPick = null;
  let selectedFolderId = null;
  let pickerTreeEl = null;

  function setPickerMode(mode) {
    if (!currentPick) return;
    currentPick.sourceMode = mode;
    const selection = mode === 'selection';
    document.querySelectorAll('[data-picker-mode]').forEach((button) => {
      const active = button.dataset.pickerMode === mode;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    $('#pickerTree').classList.toggle('hidden', selection);
    $('#pickerBookmarks').classList.toggle('hidden', !selection);
    $('#pickerSearch').classList.toggle('hidden', !selection);
    $('#pickerRecursiveLabel').classList.toggle('hidden', selection);
    $('#pickerSelectionCount').classList.toggle('hidden', !selection);
    $('#pickerHint').textContent = selection
      ? '可跨文件夹勾选。编辑会修改原书签；卡片内排序或移出卡片不会改变浏览器中的书签位置。'
      : '显示所选文件夹中的书签，浏览器中的增删改会同步到卡片。';
    if (selection) renderPickerBookmarks();
  }

  function renderPickerBookmarks() {
    if (!currentPick) return;
    const pick = currentPick;
    const list = $('#pickerBookmarks');
    list.innerHTML = '';
    $('#pickerSelectionCount').textContent = '已选择 ' + pick.selected.size + ' 个书签';
    if (!pick.nodes) { list.textContent = '正在读取书签…'; return; }
    const query = $('#pickerSearch').value.trim().toLowerCase();
    const matched = pick.nodes.filter((node) => [node.title, node.url, node.folderPath.join(' / ')].join(' ').toLowerCase().includes(query));
    matched.slice(0, 300).forEach((node) => {
      const label = document.createElement('label');
      label.className = 'picker-bookmark';
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = pick.selected.has(node.id);
      check.addEventListener('change', () => {
        if (check.checked) pick.selected.add(node.id); else pick.selected.delete(node.id);
        $('#pickerSelectionCount').textContent = '已选择 ' + pick.selected.size + ' 个书签';
      });
      const info = document.createElement('span');
      info.className = 'bookmark-info';
      const name = document.createElement('span');
      name.className = 'bookmark-name';
      name.textContent = node.title || node.url;
      const path = document.createElement('span');
      path.className = 'bookmark-path';
      path.textContent = node.folderPath.join(' / ') + ' · ' + node.url;
      info.append(name, path);
      label.append(check, info);
      list.appendChild(label);
    });
    if (!matched.length) list.textContent = '没有匹配的书签';
    else if (matched.length > 300) {
      const hint = document.createElement('p');
      hint.className = 'picker-hint';
      hint.textContent = '当前显示前 300 个结果，请搜索以选择更多书签。';
      list.appendChild(hint);
    }
  }

  async function buildTree() {
    const pick = currentPick;
    pickerTreeEl = $('#pickerTree');
    pickerTreeEl.textContent = '正在读取文件夹…';
    $('#pickerConfirm').disabled = true;
    try {
      const root = await GG.api.bookmarks.getTree();
      if (currentPick !== pick) return;
      pick.nodes = GG.CardBookmarks.flatten(root);
      pickerTreeEl.innerHTML = '';
      ((root[0] && root[0].children) || root).forEach((node) => { if (node.type === 'folder') pickerTreeEl.appendChild(buildNode(node, 0)); });
      renderPickerBookmarks();
    } catch (error) {
      if (currentPick === pick) {
        pickerTreeEl.textContent = '读取失败，请关闭后重试。';
        $('#pickerBookmarks').textContent = pickerTreeEl.textContent;
      }
    } finally {
      if (currentPick === pick) $('#pickerConfirm').disabled = !pick.nodes;
    }
  }

  function buildNode(node, depth) {
    const wrap = document.createElement('div');
    wrap.className = 'tree-node';
    const children = (node.children || []).filter((c) => c.type === 'folder');
    const count = (node.children || []).filter((c) => c.type === 'bookmark').length;
    const row = document.createElement('div');
    row.className = 'tree-row' + (selectedFolderId === node.id ? ' selected' : '');
    row.dataset.id = node.id;
    row.style.paddingLeft = (10 + depth * 4) + 'px';

    // only show a toggle arrow when the folder actually contains subfolders
    // 默认展开到二级：depth 0 的顶层文件夹默认展开（显示二级文件夹）
    const isExpanded = depth === 0;
    if (children.length) {
      const toggle = document.createElement('span');
      toggle.className = 'tw-toggle' + (isExpanded ? '' : ' collapsed');
      toggle.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 6l6 6-6 6"/></svg>`;
      toggle.addEventListener('click', (e) => { e.stopPropagation(); toggleOpen(wrap, toggle); });
      row.appendChild(toggle);
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'tw-toggle tw-toggle-empty';
      row.appendChild(spacer);
    }

    const icon = document.createElement('span');
    icon.classList.add('tw-icon');
    icon.innerHTML = GG.icon('folder');

    const radio = document.createElement('span');
    radio.classList.add('tw-radio');

    const title = document.createElement('span');
    title.className = 'tw-title';
    title.textContent = node.title || '（未命名）';

    const cnt = document.createElement('span');
    cnt.className = 'tw-count';
    cnt.textContent = count;

    row.append(radio, icon, title, cnt);
    row.addEventListener('click', () => {
      selectedFolderId = node.id;
      pickerTreeEl.querySelectorAll('.tree-row').forEach((r) => r.classList.remove('selected'));
      row.classList.add('selected');
    });

    wrap.appendChild(row);
    if (children.length) {
      const sub = document.createElement('div');
      sub.className = 'tree-children' + (isExpanded ? '' : ' collapsed');
      children.forEach((c) => sub.appendChild(buildNode(c, depth + 1)));
      wrap.appendChild(sub);
    }
    return wrap;
  }

  function toggleOpen(wrap, toggle) {
    const sub = wrap.querySelector(':scope > .tree-children');
    if (sub) { sub.classList.toggle('collapsed'); toggle.classList.toggle('collapsed'); }
  }

  function closePicker() {
    pickerWrap().classList.add('hidden');
    currentPick = null;
  }

  // Right-click on empty grid space -> "new card" menu placed in that column.
  let gridCtxEl = null;
  function createBlankCard(col) {
    const newApp = {
      id: 'app_' + Date.now(),
      title: '新卡片',
      categoryId: state.activeCategory,
      folderId: null,
      recursive: false,
      compact: true,
      fitMode: 'auto'
    };
    if (typeof col === 'number') newApp.col = col;
    else {
      const cols = computedColumnCount();
      const counts = Array.from({ length: cols }, () => 0);
      state.apps.forEach((a) => {
        const c = (typeof a.col === 'number') ? a.col : -1;
        if (c >= 0 && c < cols) counts[c]++;
      });
      let minIdx = 0;
      for (let i = 1; i < cols; i++) if (counts[i] < counts[minIdx]) minIdx = i;
      newApp.col = minIdx;
    }
    pushUndo({ type: 'removeCard', app: newApp, existed: false });
    state.apps.push(newApp);
    appendOrder(newApp.id);
    persist().then(renderCards);
  }
  function columnFromEvent(e) {
    const col = e.target.closest('.grid-col');
    if (col) return Number(col.dataset.col);
    // fallback: pick the column whose horizontal band contains the cursor
    const cols = Array.from(grid.querySelectorAll('.grid-col'));
    if (!cols.length) return 0; // empty grid: default to first column
    const x = e.clientX;
    let best = 0, bestDist = Infinity;
    cols.forEach((c, i) => {
      const r = c.getBoundingClientRect();
      const d = x < r.left ? r.left - x : (x > r.right ? x - r.right : 0);
      if (d < bestDist) { bestDist = d; best = i; }
    });
    return best;
  }
  function openGridMenu(e) {
    closeGridMenu();
    if (e.target.closest('.card')) return; // don't trigger over a card
    const col = columnFromEvent(e);
    const colEl = grid.querySelector(`.grid-col[data-col="${col}"]`);
    if (colEl) colEl.classList.add('col-target');
    const menu = document.createElement('div');
    menu.className = 'menu glass grid-ctx';
    const b = document.createElement('button');
    b.className = 'menu-item';
    b.innerHTML = GG.icon('plus') + '<span>新建卡片</span>';
    b.addEventListener('click', () => { closeGridMenu(); createBlankCard(col); });
    menu.appendChild(b);
    document.body.appendChild(menu);
    gridCtxEl = menu;
    const x = Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8);
    const y = Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8);
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
  }
  function closeGridMenu() {
    if (gridCtxEl) { gridCtxEl.remove(); gridCtxEl = null; }
    grid.querySelectorAll('.grid-col.col-target').forEach((c) => c.classList.remove('col-target'));
  }

  async function confirmPick() {
    const pick = currentPick;
    if (!pick || !pick.nodes) return;
    const { app } = pick;
    if (pick.sourceMode === 'selection') {
      const byId = new Map(pick.nodes.map((node) => [node.id, node]));
      const bookmarkRefs = Array.from(pick.selected).flatMap((id) => byId.has(id) ? [GG.CardBookmarks.reference(byId.get(id))] : []);
      pushUndo({ type: 'selectBookmarks', appId: app?.id });
      const next = app || { id: 'app_' + Date.now(), title: '自选书签', categoryId: state.activeCategory, compact: true, fitMode: 'auto' };
      Object.assign(next, { sourceMode: 'selection', folderId: null, recursive: false, bookmarkRefs, excluded: [] });
      if (next.title === '新卡片') next.title = '自选书签';
      if (!app) {
        if (pick.col != null) next.col = pick.col;
        state.apps.push(next);
        appendOrder(next.id);
      }
      closePicker();
      await persist();
      renderCards();
      return;
    }
    const folderId = selectedFolderId;
    const recursive = $('#pickerRecursive').checked;
    if (!folderId) { GG.toast.show('请选择一个文件夹', 'error'); return; }
    // 检查该文件夹是否已被其它卡片使用（排除当前编辑的卡片本身）
    const dup = state.apps.find((a) => a.folderId === folderId && a !== app);
    if (dup) {
      GG.toast.show('该文件夹已有对应的卡片「' + (dup.title || '') + '」，请更换文件夹', 'error');
      return;
    }
    $('#pickerConfirm').disabled = true;
    try {
      const [folder] = await GG.api.bookmarks.get(folderId);
      if (currentPick !== pick) return;
      if (!folder) throw new Error('文件夹已不存在');
      pushUndo({ type: 'setCardFolder', appId: app?.id });
      const next = app || { id: 'app_' + Date.now(), categoryId: state.activeCategory, compact: true, fitMode: 'auto' };
      Object.assign(next, { title: folder.title || '新卡片', sourceMode: 'folder', folderId, recursive, bookmarkRefs: [], excluded: [] });
      if (!app) {
        if (pick.col != null) next.col = pick.col;
        state.apps.push(next);
        appendOrder(next.id);
      }
      closePicker();
      await persist();
      renderCards();
    } catch (error) {
      GG.toast.show('设置失败：' + error.message, 'error');
    } finally {
      if (currentPick === pick) $('#pickerConfirm').disabled = false;
    }
  }

  // ---------- Undo ----------
  function pushUndo(entry, prune = true) {
    state.history.push({ snapshot: JSON.stringify({ apps: state.apps, categories: state.categories, cardOrder, categoryOrders, activeCategory: state.activeCategory }), entry });
    if (state.history.length > 30) state.history.shift();
    render(state.history.length);
  }

  async function undo() {
    const last = state.history.pop();
    if (!last) return;
    const snap = JSON.parse(last.snapshot);
    state.apps = snap.apps;
    state.categories = snap.categories;
    categoryOrders = snap.categoryOrders || categoryOrders;
    state.activeCategory = snap.activeCategory || state.activeCategory;
    cardOrder = snap.cardOrder;
    persist().then(renderAll);
    GG.toast.show('已撤回', 'success');
    render(state.history.length);
  }

  // ---------- 所有书签 浮窗 ----------
  // 点击工具栏最左侧按钮弹出居中浮窗：左侧文件夹导航树，右侧内容区。
  // 支持即时搜索（匹配时右侧平铺全部结果）与纯键盘操作。
  function wireAllBookmarks() {
    const btn = $('#btnAllBm');
    if (!btn) return;
    btn.innerHTML = GG.icon('allBookmarks');

    const MAX_RESULTS = 300; // 单侧最多渲染条数，保证大书签库不卡
    let overlay = null;      // 遮罩根元素（open 时存在）
    let flat = null;         // 扁平书签列表 [{id,title,url,path,folderId}]
    let folders = null;      // 文件夹树 [{id,title,path,depth,bookmarks,children,total}]
    let folderById = null;   // id -> folder 节点（含虚拟 'all'）
    let selectedId = 'all';  // 当前选中文件夹 id
    let recursive = true;    // 内容区是否包含子文件夹
    let items = [];          // 当前可键盘导航的 .allbm-item 元素
    let activeIdx = -1;
    let searching = false;
    let contextMenu = null;
    let loadVersion = 0;

    const ARROW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 6l6 6-6 6"/></svg>';

    function open() {
      if (overlay) { close(); return; }
      buildPop();
      overlay.classList.add('open');
      loadData();
      const input = overlay.querySelector('.allbm-search input');
      setTimeout(() => input.focus(), 0);
    }

    function close() {
      if (!overlay) return;
      closeContextMenu();
      loadVersion++;
      overlay.remove();
      overlay = null; items = []; activeIdx = -1; searching = false;
      btn.focus();
    }

    function closeContextMenu() {
      if (contextMenu) { contextMenu.remove(); contextMenu = null; }
    }

    function openContextMenu(e, bookmark) {
      e.preventDefault();
      e.stopPropagation();
      closeContextMenu();
      const menu = document.createElement('div');
      menu.className = 'menu glass allbm-ctx';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-label', '书签操作');
      const add = (label, icon, action, danger = false) => {
        const button = document.createElement('button');
        button.className = 'menu-item' + (danger ? ' danger' : '');
        button.setAttribute('role', 'menuitem');
        button.innerHTML = GG.icon(icon) + '<span></span>';
        button.querySelector('span').textContent = label;
        button.addEventListener('click', () => {
          closeContextMenu();
          overlay?.querySelector('.allbm-search input').focus();
          action();
        });
        menu.appendChild(button);
      };
      add('编辑书签', 'settings', () => editBookmark(bookmark));
      const pinIndex = () => state.pinned.findIndex(pin => pin.url === bookmark.url);
      if (pinIndex() === -1) {
        add('置顶', 'target', () => {
          addPin(bookmark.url, bookmark.title);
          GG.toast.show('已添加到置顶', 'success');
        });
      } else {
        add('取消置顶', 'backspace', () => {
          const index = pinIndex();
          if (index === -1) return;
          removePin(index);
          GG.toast.show('已取消置顶', 'success');
        });
      }
      add('删除书签', 'trash', async () => {
        if (!confirm(`确定删除书签“${bookmark.title || bookmark.url}”？`)) return;
        try {
          await GG.api.bookmarks.remove(bookmark.id);
          GG.toast.show('已删除', 'success');
        } catch (error) {
          GG.toast.show('删除失败：' + error.message, 'error');
        }
      }, true);
      overlay.appendChild(menu);
      contextMenu = menu;
      menu.style.left = Math.max(8, Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8)) + 'px';
      menu.style.top = Math.max(8, Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8)) + 'px';
      menu.querySelector('button').focus();
      menu.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        const buttons = Array.from(menu.querySelectorAll('button'));
        const index = buttons.indexOf(document.activeElement);
        buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length].focus();
      });
    }

    function buildPop() {
      overlay = document.createElement('div');
      overlay.className = 'allbm-overlay';
      overlay.innerHTML =
        '<div class="allbm-pop">' +
          '<div class="allbm-head">' +
            '<div class="allbm-search">' +
              '<span class="allbm-se-icon">' + GG.icon('search') + '</span>' +
              '<input type="text" placeholder="搜索所有书签…（↑↓ 选择，Enter|左键 打开，Esc 关闭, Ctrl+Enter|Ctrl+左键 后台打开）" autocomplete="off" spellcheck="false">' +
              '<button class="allbm-clear" tabindex="-1">' + GG.icon('close_x') + '</button>' +
            '</div>' +
            '<button class="allbm-close" tabindex="-1">' + GG.icon('close_x') + '</button>' +
          '</div>' +
          '<div class="allbm-main">' +
            '<div class="allbm-nav"></div>' +
            '<div class="allbm-content">' +
              '<div class="allbm-content-head">' +
                '<span class="c-path"></span>' +
                '<label class="c-recursive"><input type="checkbox" checked> 含子文件夹</label>' +
                '<span class="c-count"></span>' +
              '</div>' +
              '<div class="allbm-body"></div>' +
            '</div>' +
          '</div>' +
        '</div>';

      const input = overlay.querySelector('.allbm-search input');
      const clearBtn = overlay.querySelector('.allbm-clear');
      const recChk = overlay.querySelector('.c-recursive input');

      input.addEventListener('input', () => {
        // 中文输入法下按反引号键会输入「·」，此时视为关闭面板的快捷键
        if (/[·・、]/.test(input.value)) { close(); return; }
        overlay.querySelector('.allbm-search').classList.toggle('has-q', !!input.value);
        render(input.value.trim());
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); moveActive(1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); moveActive(-1); }
        else if (e.key === 'Enter') {
          e.preventDefault();
          const it = items[activeIdx] || items[0];
          if (it) openItem(it, e.ctrlKey || e.metaKey);
        }
        else if (e.key === 'Escape') {
          e.stopPropagation();
          if (input.value) { input.value = ''; overlay.querySelector('.allbm-search').classList.remove('has-q'); render(''); }
          else close();
        }
      });
      clearBtn.addEventListener('click', () => {
        input.value = '';
        overlay.querySelector('.allbm-search').classList.remove('has-q');
        render('');
        input.focus();
      });
      overlay.querySelector('.allbm-close').addEventListener('click', close);
      overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
      overlay.addEventListener('mousedown', (e) => {
        if (contextMenu && !contextMenu.contains(e.target)) closeContextMenu();
      });
      overlay.addEventListener('scroll', closeContextMenu, true);
      overlay.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        if (contextMenu) {
          closeContextMenu();
          input.focus();
        } else close();
      });
      recChk.addEventListener('change', () => {
        recursive = recChk.checked;
        renderContent();
      });
      document.body.appendChild(overlay);
    }

    async function loadData() {
      if (!overlay) return;
      const currentOverlay = overlay;
      const version = ++loadVersion;
      const body = currentOverlay.querySelector('.allbm-body');
      closeContextMenu();
      body.innerHTML = '<div class="allbm-empty">加载中…</div>';
      try {
        const tree = await GG.api.bookmarks.getTree();
        if (overlay !== currentOverlay || version !== loadVersion) return;
        flat = [];
        folders = [];
        folderById = new Map();
        const roots = (tree[0] && tree[0].children) || tree || [];
        // 根级散书签（不在任何文件夹内）归入一个虚拟分组
        const loose = roots.filter((n) => n.type === 'bookmark');
        roots.filter((n) => n.type === 'folder').forEach((n) => walkNode(n, '', 0, folders));
        if (loose.length) {
          const vf = { id: '__loose__', title: '未归档', path: '未归档', depth: 0, bookmarks: [], children: [], total: loose.length };
          loose.forEach((c) => {
            const b = { id: c.id, title: c.title || c.url, url: c.url, path: '', folderId: '__loose__' };
            flat.push(b);
            vf.bookmarks.push(b);
          });
          folders.push(vf);
          folderById.set(vf.id, vf);
        }
        // 虚拟「全部书签」根节点
        folderById.set('all', { id: 'all', title: '全部书签', path: '全部书签', depth: -1, bookmarks: flat, children: folders, total: flat.length });
        if (!folderById.has(selectedId)) selectedId = 'all';
        renderNav();
        render(overlay.querySelector('.allbm-search input').value.trim());
      } catch (e) {
        if (overlay !== currentOverlay || version !== loadVersion) return;
        body.innerHTML = '<div class="allbm-empty">书签加载失败</div>';
      }
    }

    // 递归收集：flat 用于搜索；folders 用于左侧导航树
    function walkNode(node, parentPath, depth, siblings) {
      if (node.type !== 'folder') return;
      const path = parentPath ? parentPath + ' / ' + (node.title || '（未命名）') : (node.title || '（未命名）');
      const f = { id: node.id, title: node.title || '（未命名）', path, depth, bookmarks: [], children: [] };
      siblings.push(f);
      folderById.set(f.id, f);
      (node.children || []).forEach((c) => {
        if (c.type === 'folder') walkNode(c, path, depth + 1, f.children);
        else if (c.type === 'bookmark') {
          const b = { id: c.id, title: c.title || c.url, url: c.url, path: parentPath, folderId: node.id };
          flat.push(b);
          f.bookmarks.push(b);
        }
      });
      // total = 直属 + 子孙，便于文件夹计数展示
      f.total = f.children.reduce((s, c) => s + (c.total || 0), f.bookmarks.length);
    }

    /* ---- 左侧导航树 ---- */
    function renderNav() {
      const nav = overlay.querySelector('.allbm-nav');
      nav.innerHTML = '';
      const frag = document.createDocumentFragment();
      // 固定顶部「全部书签」入口
      frag.appendChild(buildNavRow(folderById.get('all'), true));
      folders.forEach((f) => frag.appendChild(buildNavRow(f, false)));
      nav.appendChild(frag);
    }

    function buildNavRow(f, isAll) {
      const wrap = document.createElement('div');
      const row = document.createElement('div');
      row.className = 'allbm-nav-row' + (f.id === selectedId ? ' selected' : '');
      row.dataset.id = f.id;
      row.style.paddingLeft = (8 + (isAll ? 0 : f.depth) * 14) + 'px';
      const hasKids = !isAll && f.children.length > 0;
      row.innerHTML =
        (hasKids ? '<span class="tw-arrow">' + ARROW + '</span>' : '<span class="tw-arrow" style="visibility:hidden">' + ARROW + '</span>') +
        '<span class="f-ico">' + GG.icon(isAll ? 'allBookmarks' : 'folder') + '</span>' +
        '<span class="f-name"></span>' +
        '<span class="f-count">' + (f.total || 0) + '</span>';
      row.querySelector('.f-name').textContent = f.title;
      wrap.appendChild(row);

      let childBox = null;
      if (hasKids) {
        childBox = document.createElement('div');
        childBox.className = 'allbm-nav-children' + (f.depth >= 1 ? ' collapsed' : '');
        if (f.depth >= 1) row.classList.add('collapsed');
        f.children.forEach((c) => childBox.appendChild(buildNavRow(c, false)));
        wrap.appendChild(childBox);
      }

      row.addEventListener('click', (e) => {
        // 点箭头只折叠/展开；点其余部分选中
        if (e.target.closest('.tw-arrow') && hasKids) {
          row.classList.toggle('collapsed');
          childBox.classList.toggle('collapsed');
          return;
        }
        selectFolder(f.id);
      });
      return wrap;
    }

    function selectFolder(id) {
      selectedId = id;
      overlay.querySelectorAll('.allbm-nav-row').forEach((r) => r.classList.toggle('selected', r.dataset.id === id));
      renderContent();
    }

    /* ---- 右侧内容区 ---- */
    function render(query) {
      if (!overlay || !flat) return;
      closeContextMenu();
      searching = !!query;
      const recLabel = overlay.querySelector('.c-recursive');
      recLabel.style.display = searching ? 'none' : '';
      if (searching) renderSearch(query.toLowerCase());
      else renderContent();
    }

    function renderContent() {
      const f = folderById.get(selectedId);
      if (!f) return;
      const pathEl = overlay.querySelector('.c-path');
      const countEl = overlay.querySelector('.c-count');
      const body = overlay.querySelector('.allbm-body');
      pathEl.textContent = f.path;
      body.innerHTML = '';
      items = []; activeIdx = -1;

      // 收集要显示的书签；recursive 时按文件夹分组
      const frag = document.createDocumentFragment();
      let total = 0;
      const addGroup = (title, list) => {
        if (!list.length) return;
        total += list.length;
        if (title) {
          const g = document.createElement('div');
          g.className = 'allbm-group';
          g.innerHTML = '<span class="f-ico">' + GG.icon('folder') + '</span><span></span>';
          g.querySelector('span:last-child').textContent = title;
          frag.appendChild(g);
        }
        list.slice(0, MAX_RESULTS).forEach((b) => frag.appendChild(buildItemEl(b, false)));
      };

      if (selectedId === 'all' || !recursive) {
        // 「全部书签」或不含子文件夹：平铺展示
        addGroup('', selectedId === 'all' ? flat : f.bookmarks);
      } else {
        // 本文件夹直属 + 每个子文件夹一组（组内含其全部子孙书签）
        addGroup('', f.bookmarks);
        f.children.forEach((c) => addGroup(c.title, allBookmarksOf(c)));
      }

      countEl.textContent = total + ' 个书签' + (total > MAX_RESULTS ? '（仅显示前 ' + MAX_RESULTS + '）' : '');
      if (!total) body.innerHTML = '<div class="allbm-empty">这个文件夹是空的</div>';
      else body.appendChild(frag);
      afterRenderItems();
    }

    // 收集某文件夹下（含所有子孙）的书签
    function allBookmarksOf(node) {
      let out = node.bookmarks.slice();
      node.children.forEach((c) => { out = out.concat(allBookmarksOf(c)); });
      return out;
    }

    function renderSearch(q) {
      const pathEl = overlay.querySelector('.c-path');
      const countEl = overlay.querySelector('.c-count');
      const body = overlay.querySelector('.allbm-body');
      pathEl.textContent = '搜索：“' + q + '”';
      body.innerHTML = '';
      items = []; activeIdx = -1;

      const words = q.split(/\s+/).filter(Boolean);
      const matched = [];
      for (const b of flat) {
        const hay = (b.title + ' ' + b.url).toLowerCase();
        if (words.every((w) => hay.includes(w))) matched.push(b);
        if (matched.length >= MAX_RESULTS) break;
      }
      countEl.textContent = '匹配 ' + matched.length + (matched.length >= MAX_RESULTS ? '+' : '') + ' / 共 ' + flat.length + ' 个';
      if (!matched.length) { body.innerHTML = '<div class="allbm-empty">没有匹配的书签</div>'; return; }
      const frag = document.createDocumentFragment();
      matched.forEach((b) => frag.appendChild(buildItemEl(b, true, words[0])));
      body.appendChild(frag);
      afterRenderItems();
    }

    function afterRenderItems() {
      items = Array.from(overlay.querySelectorAll('.allbm-item'));
      if (items.length) setActive(0);
      overlay.querySelector('.allbm-body').scrollTop = 0;
    }

    function buildItemEl(b, showPath, query) {
      const el = document.createElement('div');
      el.className = 'allbm-item';
      el.dataset.url = b.url;
      const ico = document.createElement('span');
      ico.className = 'b-ico';
      GG.renderFavicon(ico, b.url, b.title, (state.settings && state.settings.faviconSource) || GG.DEFAULTS.faviconSource);
      const main = document.createElement('div');
      main.className = 'b-main';
      const title = document.createElement('div');
      title.className = 'b-title';
      if (query) title.innerHTML = highlight(b.title, query);
      else title.textContent = b.title;
      main.appendChild(title);
      if (showPath && b.path) {
        const p = document.createElement('div');
        p.className = 'b-path';
        p.textContent = b.path;
        main.appendChild(p);
      }
      el.append(ico, main);
      el.addEventListener('click', (e) => openItem(el, e.ctrlKey || e.metaKey));
      el.addEventListener('contextmenu', (e) => {
        setActive(items.indexOf(el));
        openContextMenu(e, b);
      });
      el.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); openItem(el, true); } });
      el.addEventListener('mousemove', () => { const i = items.indexOf(el); if (i >= 0 && i !== activeIdx) setActive(i); });
      return el;
    }

    function highlight(text, word) {
      if (!word) return escapeHtml(text);
      const w = word.toLowerCase();
      const i = text.toLowerCase().indexOf(w);
      if (i < 0) return escapeHtml(text);
      return escapeHtml(text.slice(0, i)) + '<mark>' + escapeHtml(text.slice(i, i + w.length)) + '</mark>' + escapeHtml(text.slice(i + w.length));
    }
    function escapeHtml(s) {
      return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function setActive(i) {
      if (!items.length) return;
      activeIdx = Math.max(0, Math.min(i, items.length - 1));
      items.forEach((el, idx) => el.classList.toggle('active', idx === activeIdx));
    }
    function moveActive(delta) {
      if (!items.length) return;
      setActive((activeIdx + delta + items.length) % items.length);
      items[activeIdx].scrollIntoView({ block: 'nearest' });
    }

    function openItem(el, background) {
      const url = el.dataset.url;
      if (!url) return;
      if (background) GG.api.tabs.create({ url, active: false });
      else { GG.api.tabs.create({ url }); close(); }
    }

    btn.addEventListener('click', (e) => { e.stopPropagation(); open(); });
    // 同步编辑、删除及整理器中的更改，保留当前文件夹与搜索词。
    const refreshIfOpen = () => { if (overlay) loadData(); };
    GG.api.bookmarks.onChanged.addListener(refreshIfOpen);
    GG.api.bookmarks.onRemoved.addListener(refreshIfOpen);
    GG.api.bookmarks.onCreated.addListener(refreshIfOpen);
    GG.api.bookmarks.onMoved.addListener(refreshIfOpen);

    // 全局快捷键：按「反引号」物理键（数字 1 左侧）切换浮窗。
    // - 英文输入法：keydown 直接触发，可开/关并屏蔽字符。
    // - 中文输入法：keydown 无法可靠拦截，由搜索框的 input 检测到「·」后关闭面板（见 search input 监听）。
    // - 浮窗未开：任何输入框外按该键直接打开；空输入框按该键也打开，已有关键词则不劫持。
    document.addEventListener('keydown', (e) => {
      if (e.code !== 'Backquote') return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const inField = e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable);
      if (overlay) {
        // 面板打开时屏蔽该按键，直接关闭，避免在搜索框输入字符
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
      // 输入框已有关键词时不劫持（正常输入）；空输入框按该键则打开浮窗
      if (inField && e.target.value) return;
      e.preventDefault();
      open();
    });
  }

  // 在当前起始页内复用整理器，保留其拖拽、多选和撤销功能。
  function openOrganizer() {
    if (document.querySelector('.organizer-dialog')) return;
    closeTileMenu();
    const dialog = document.createElement('dialog');
    dialog.className = 'organizer-dialog';
    dialog.setAttribute('aria-label', '整理书签');
    const frame = document.createElement('iframe');
    frame.title = '整理书签';
    frame.src = GG.api.runtime.getURL('pages/organizer/organizer.html') + '?embedded=1';
    dialog.appendChild(frame);
    const onMessage = (event) => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      if (event.data?.type === 'gg-organizer-close') dialog.close();
    };
    window.addEventListener('message', onMessage);
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener('close', () => {
      window.removeEventListener('message', onMessage);
      dialog.remove();
      $('#btnOrganize').focus();
    }, { once: true });
    document.body.appendChild(dialog);
    dialog.showModal();
  }

  // ---------- Buttons ----------
  function wireButtons() {
    // 主题模式切换
    document.querySelectorAll('.theme-btn').forEach((b) => {
      b.addEventListener('click', () => {
        document.querySelectorAll('.theme-btn').forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
        editSetting('theme', b.dataset.theme);
        saveSettingsPreservingSyncMeta();
        document.documentElement.dataset.theme = state.settings.theme;
      });
    });
    wireViewMenu();
    syncViewBtn();
    wireAllBookmarks();
    $('#btnSettings').innerHTML = GG.icon('settings');
    $('#btnSettings').addEventListener('click', () => {
      const panel = document.getElementById('ntSettings');
      if (panel) panel.classList.toggle('open');
    });
    const ntSettingsClose = document.getElementById('ntSettingsClose');
    if (ntSettingsClose) ntSettingsClose.addEventListener('click', () => {
      const panel = document.getElementById('ntSettings');
      if (panel) panel.classList.remove('open');
    });
    const btnHelp = $('#btnHelp');
    if (btnHelp) {
      btnHelp.innerHTML = GG.icon('help');
      btnHelp.addEventListener('click', () => GG.api.tabs.create({ url: GG.api.runtime.getURL('pages/help/help.html') }));
    }
    const btnOrg = $('#btnOrganize');
    btnOrg.innerHTML = GG.icon('bookmark');
    btnOrg.addEventListener('click', openOrganizer);
    const btnAdd = $('#btnAddCard');
    btnAdd.innerHTML = GG.icon('addCard');
    btnAdd.dataset.tip = '卡片添加：新增一个书签卡片';
    btnAdd.addEventListener('click', () => createBlankCard());
    $('#pickerClose').addEventListener('click', closePicker);
    $('#pickerConfirm').addEventListener('click', confirmPick);
    document.querySelectorAll('[data-picker-mode]').forEach((button) => {
      button.addEventListener('click', () => setPickerMode(button.dataset.pickerMode));
    });
    $('#pickerSearch').addEventListener('input', renderPickerBookmarks);
    // search
    $('#seGo').addEventListener('click', doSearch);
    $('#searchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
    $('#seIcon').addEventListener('click', () => {
      const menu = $('#seMenu');
      menu.classList.toggle('open');
    });
    buildSeMenu();
    // accent color fast pick on header
  }

  function buildSeMenu() {
    const menu = $('#seMenu');
    menu.innerHTML = '';
    Object.entries(GG.SEARCH_ENGINES).forEach(([key, se]) => {
      const b = document.createElement('button');
      b.className = 'menu-item' + (key === state.settings.searchEngine ? ' selected' : '');
      b.innerHTML = `<span class="se-mini" style="background-image:url('../../icons/se/${key}.svg')"></span><span></span>`;
      b.querySelector('span:last-child').textContent = se.name;
      b.addEventListener('click', () => {
        editSetting('searchEngine', key);
        saveSettingsPreservingSyncMeta();
        renderSearchEngine();
        menu.classList.remove('open');
      });
      menu.appendChild(b);
    });
  }

  function render(countHas) {
    const btn = $('#btnUndo');
    if (btn) btn.disabled = state.history.length === 0;
  }
  // ---------- Master render ----------
  function renderAll() {
    renderCats();
    renderPinbar();
    renderCards();
    render(state.history.length);
    // keep active category button visible
    const cat = document.querySelector(`.cat[data-id="${state.activeCategory}"]`);
    if (cat) cat.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    persist();
  }

  // 重新从存储加载数据并渲染，但不写回（用于外部导入/清除后的同步）
  async function reloadAndRender() {
    await loadPersistent();
    renderCats();
    renderPinbar();
    renderCards();
    render(state.history.length);
    const cat = document.querySelector(`.cat[data-id="${state.activeCategory}"]`);
    if (cat) cat.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // ---------- 页脚同步警告 ----------
  // 当同步状态存在冲突 / 大变更或错误时，在页脚版本号右侧显示警告；用户可点击清除。
  // 清除状态持久化（按警告签名），新警告出现时重新显示。
  const WARN_DISMISS_KEY = 'syncWarningDismissed';
  let currentWarnSig = '';
  async function currentWarning() {
    try {
      if (!GG.Sync || !GG.Sync.getSyncState) return null;
      const st = await GG.Sync.getSyncState();
      if (st && st.conflict && st.conflict.type) {
        return { sig: 'conflict:' + (st.conflict.time || ''), msg: st.conflict.type === 'big-change' ? '远端变更较大，需确认' : '本地与远端存在冲突，待处理' };
      }
      if (st && st.lastError) {
        return { sig: 'error:' + (st.lastCheckAt || ''), msg: st.lastError };
      }
      return null;
    } catch (e) {
      return null;
    }
  }
  async function renderFooterWarning() {
    const box = $('#footerWarning');
    if (!box) return;
    const warn = await currentWarning();
    let dismissed = '';
    try { const d = await GG.api.storage.get(WARN_DISMISS_KEY); dismissed = (d && d[WARN_DISMISS_KEY]) || ''; } catch (e) {}
    if (!warn || warn.sig === dismissed) {
      box.hidden = true;
      return;
    }
    currentWarnSig = warn.sig;
    const msgEl = $('#footerWarningMsg');
    if (msgEl) msgEl.textContent = warn.msg;
    if (!box.dataset.wired) {
      box.dataset.wired = '1';
      const clearBtn = $('#footerWarningClear');
      if (clearBtn) {
        clearBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          try { await GG.api.storage.set({ [WARN_DISMISS_KEY]: currentWarnSig }); } catch (err) {}
          box.hidden = true;
        });
      }
    }
    box.hidden = false;
  }

  // 当用户在页面主体（非输入框、非弹层/菜单/面板）直接敲打可打印字符时，
  // 视为有搜索意图，自动把焦点移到顶部搜索栏并把当前按键字符带入。
  function wireTypeToSearch() {
    const input = $('#searchInput');
    if (!input) return;
    // 当前是否存在需要屏蔽自动聚焦的弹层 / 菜单 / 面板
    const popupOpen = () => (
      document.querySelector('#seMenu.open, #viewMenu.open, .cat-ctx, .tile-ctx, .pin-ctx, .grid-ctx, .allbm-overlay') ||
      document.querySelector('#ntSettings.open, .organizer-dialog[open]') ||
      !document.querySelector('#folderPickerWrap')?.classList.contains('hidden') ||
      !document.querySelector('#cpOverlay')?.classList.contains('hidden')
    );
    const isFormField = (t) =>
      t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);

    document.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;        // 保留 Ctrl/Cmd/Alt 快捷键
      if (e.isComposing) return;                             // 输入法组合中不抢焦点
      if (isFormField(e.target)) return;                     // 已在输入框中
      if (popupOpen()) return;                               // 有弹层/菜单/面板时不动
      const key = e.key;
      if (key.length !== 1) return;                          // 仅处理单个可打印字符
      if (e.code === 'Backquote') return;                    // 反引号键保留为面板快捷键，不带入搜索栏
      // 聚焦搜索栏并把该字符带入
      e.preventDefault();
      input.focus();
      const val = input.value;
      const start = input.selectionStart || 0;
      const end = input.selectionEnd || 0;
      input.value = val.slice(0, start) + key + val.slice(end);
      const caret = start + key.length;
      input.setSelectionRange(caret, caret);
      // 触发输入事件以刷新搜索提示与渲染
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  // ---------- Init ----------
  async function init() {
    await loadPersistent();
    // 页脚显示扩展版本号（从 manifest 读取，保持同步）
    try {
      const v = chrome.runtime.getManifest().version;
      const el = document.getElementById('footerVersion');
      if (el) el.textContent = 'v' + v;
    } catch (e) { /* 忽略 */ }
    renderFooterWarning();
    // recompute order for robustness
    applyBg();
    renderSearchEngine();
    wireButtons();
    wireImportFolder();
    wirePinbar();
    wireHScroll();
    if (GG.Sync && GG.Sync.scheduleAlarm) GG.Sync.scheduleAlarm();
    enableGridDrag();
    enableColumnDrop();
    // close menus on outside click / scroll / escape
    document.addEventListener('click', (e) => {
      const menu = $('#seMenu');
      if (!e.target.closest('#seIcon') && !e.target.closest('#seMenu')) menu.classList.remove('open');
      if (!e.target.closest('.cat-ctx')) closeCatMenu();
      if (!e.target.closest('.tile-ctx')) closeTileMenu();
      if (!e.target.closest('.pin-ctx')) closePinMenu();
    });
    document.addEventListener('contextmenu', (e) => {
      if (!e.target.closest('.cat')) closeCatMenu();
      if (!e.target.closest('.tile')) closeTileMenu();
      if (!e.target.closest('.pin-item')) closePinMenu();
      e.preventDefault();
    });
    grid.addEventListener('contextmenu', (e) => {
      if (e.target.closest('.card')) return; // let card handle its own (none) / default
      e.preventDefault();
      openGridMenu(e);
    });
    document.addEventListener('click', (e) => { if (!e.target.closest('.grid-ctx')) closeGridMenu(); });
    document.addEventListener('scroll', closeCatMenu, true);
    document.addEventListener('scroll', closeTileMenu, true);
    document.addEventListener('scroll', closePinMenu, true);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeCatMenu(); closeGridMenu(); closeTileMenu(); closePinMenu(); } });

    // 用户有输入文字的意图时（在非输入框处按下可打印字符键），自动聚焦顶部搜索栏，
    // 并把当前按键对应的字符带入搜索栏。
    wireTypeToSearch();

    renderAll();

    // listen for settings / data changes from settings page (import / clear)
    GG.api.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes && 'syncState' in changes) renderFooterWarning();
      const cardsChanged = ['apps', 'categories', 'orderByCat', 'activeCat', 'pinned'].some((k) => k in changes);
      if (changes.settings) {
        const prevSettings = state.settings;
        const nextSettings = changes.settings.newValue || {};
        const substantive = settingsSubstantiallyChanged(prevSettings, nextSettings);
        state.settings = Object.assign({}, GG.DEFAULTS, nextSettings);
        window.__ggSettings = state.settings;
        // 仅在实质内容变化时才重渲染 UI 与触发同步；
        // 同步引擎自动写入的元数据字段（lastSyncAt / lastLocalChangeAt / lastRemoteModified /
        // lastSyncedFingerprint / configVersion）变化时既不重绘也不触发同步，
        // 避免书签更改或同步完成后产生多余的渲染与重复同步。
        if (substantive) {
          const prevCols = prevSettings.cardCols;
          const prevMinW = prevSettings.cardMinWidth;
          const prevFavicon = prevSettings && prevSettings.faviconSource;
          applyBg();
          renderSearchEngine();
          syncViewBtn();
          syncViewMenu();
          applyCardCols(); // 应用固定列数与最小宽度
          if (prevCols !== state.settings.cardCols || prevMinW !== state.settings.cardMinWidth) renderCards();
          else if (prevFavicon !== state.settings.faviconSource) renderCards(); // 图标来源变化需重绘
          else renderCards(); // refresh compact state from global setting
          // 设置变更同步由后台统一触发（见 lib/sync.js handleSettingsChange），
          // 避免多个 newtab 标签页各自触发导致重复上传。
        }
      }
      if (cardsChanged) {
        // 拖拽高度等局部操作触发的保存，不重渲染整树，避免重置卡片状态
        if (!suppressCardRender) reloadAndRender();
      }
    });
    // 后台定时同步的结果通知（仅影响提示，不影响同步本身）
    GG.api.runtime.onMessage.addListener((msg) => {
      if (!msg || msg.type !== 'gg-sync-log') return;
      if (GG.toast) {
        if (msg.ok) GG.toast.show(msg.msg || '同步成功', 'success');
        else GG.toast.show(msg.msg || '同步失败', 'error');
      }
    });
    // folder renamed elsewhere -> sync card title; 书签重命名 -> 同步卡片内书签项标题
    GG.api.bookmarks.onChanged.addListener((id, changeInfo) => {
      if (changeInfo.url !== undefined) {
        GG.api.bookmarks.get(id).then((nodes) => {
          if (nodes[0]) return refreshCardsForFolder(nodes[0].parentId);
        }).catch(() => {});
        return;
      }
      if (changeInfo.title === undefined) return;
      // 1) 若是文件夹（某卡片绑定的 folderId）被重命名，同步卡片标题
      const app = state.apps.find((a) => a.folderId === id);
      if (app) {
        refreshCardsForFolder(id);
        app.title = changeInfo.title;
        persist();
        const card = document.querySelector(`.card[data-folder-id="${CSS.escape(id)}"]`);
        if (card) {
          const t = card.querySelector('.card-title');
          if (t && !t.querySelector('input')) t.textContent = changeInfo.title;
        }
        return;
      }
      // 2) 若是书签项被重命名，同步卡片内对应的书签项标题
      document.querySelectorAll(`.tile[data-bookmark-id="${CSS.escape(id)}"]`).forEach((tile) => {
        const titleEl = tile.querySelector('.tile-title');
        if (titleEl) titleEl.textContent = changeInfo.title;
        tile.dataset.title = changeInfo.title;
      });
      // Rebuild event handlers too: their bookmark objects must carry the latest title.
      GG.api.bookmarks.get(id).then((nodes) => {
        if (nodes[0]) return refreshCardsForFolder(nodes[0].parentId);
      }).catch(() => {});
    });
    // 书签被创建/删除/移动时：刷新受影响文件夹绑定的卡片（不触发书签上传，上传由后台处理）
    GG.api.bookmarks.onCreated.addListener((id, node) => { if (node && node.parentId) refreshCardsForFolder(node.parentId); });
    GG.api.bookmarks.onRemoved.addListener((id, info) => { if (info && info.parentId) refreshCardsForFolder(info.parentId); });
    GG.api.bookmarks.onMoved.addListener((id, info) => {
      if (info && info.parentId) refreshCardsForFolder(info.parentId);
      if (info && info.oldParentId && info.oldParentId !== info.parentId) refreshCardsForFolder(info.oldParentId);
    });

    // reload everything when config imported/cleared from settings page
    GG.api.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'gg-config-imported') {
        reloadAndRender();
      }
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
