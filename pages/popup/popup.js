(() => {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const $ = (selector) => document.querySelector(selector);

  let folders = [];
  let recents = [];
  let searchMatches = [];
  let tree = [];
  let byId = new Map();
  let childrenMap = new Map();
  let roots = [];
  let primaryRoot = null;
  let leftNavIds = [];

  let activeLeftId = null;
  let rightParentId = null;
  let selectedId = null;
  let activePane = 'left';
  let createParentId = null;

  let busy = false;
  let ready = false;
  let saved = false;
  let existing = [];
  let bookmarkId = '';
  let confirmingRemove = false;
  let removeConfirmTimer = null;

  function createSvg(kind) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    const add = (tag, attrs) => {
      const el = document.createElementNS(SVG_NS, tag);
      Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
      svg.appendChild(el);
    };

    if (kind === 'folder') {
      add('path', { d: 'M3 7a2 2 0 0 1 2-2h4.6l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z' });
    } else if (kind === 'chevron') {
      add('path', { d: 'm9 6 6 6-6 6' });
    } else if (kind === 'check') {
      svg.setAttribute('stroke-width', '2.8');
      add('path', { d: 'm5 12.5 4.2 4.2L19 7' });
    } else if (kind === 'clock') {
      add('circle', { cx: '12', cy: '12', r: '9' });
      add('path', { d: 'M12 7v5l3 2' });
    } else if (kind === 'plus') {
      add('path', { d: 'M12 5v14M5 12h14' });
    }
    return svg;
  }

  function appendHighlightedText(container, text, query) {
    const str = String(text || '');
    const terms = String(query || '').trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length || !str) {
      container.appendChild(document.createTextNode(str));
      return;
    }
    const lower = str.toLocaleLowerCase();
    const ranges = [];
    for (const term of terms) {
      let start = 0;
      while (start < lower.length) {
        const idx = lower.indexOf(term, start);
        if (idx === -1) break;
        ranges.push([idx, idx + term.length]);
        start = idx + term.length;
      }
    }
    if (!ranges.length) {
      container.appendChild(document.createTextNode(str));
      return;
    }
    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const merged = [];
    for (const [s, e] of ranges) {
      if (!merged.length || s > merged[merged.length - 1][1]) {
        merged.push([s, e]);
      } else if (e > merged[merged.length - 1][1]) {
        merged[merged.length - 1][1] = e;
      }
    }
    let cursor = 0;
    for (const [s, e] of merged) {
      if (s > cursor) container.appendChild(document.createTextNode(str.slice(cursor, s)));
      const mark = document.createElement('mark');
      mark.className = 'hl';
      mark.textContent = str.slice(s, e);
      container.appendChild(mark);
      cursor = e;
    }
    if (cursor < str.length) container.appendChild(document.createTextNode(str.slice(cursor)));
  }

  function isSafeFaviconUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
      const parsed = new URL(url);
      if (['http:', 'https:', 'chrome-extension:'].includes(parsed.protocol)) return true;
      if (parsed.protocol === 'data:' && /^data:image\/(png|jpeg|jpg|gif|webp|x-icon|vnd\.microsoft\.icon);/i.test(url)) {
        return true;
      }
    } catch (_) {
      return false;
    }
    return false;
  }

  function setFavicon(url) {
    const img = $('#siteFavicon');
    const fallback = $('#siteFavFallback');
    if (!isSafeFaviconUrl(url)) {
      img.classList.add('hidden');
      img.removeAttribute('src');
      fallback.classList.remove('hidden');
      return;
    }
    img.onload = () => {
      img.classList.remove('hidden');
      fallback.classList.add('hidden');
    };
    img.onerror = () => {
      img.classList.add('hidden');
      fallback.classList.remove('hidden');
    };
    img.src = url;
  }

  function setStatus(text, kind = '') {
    const statusEl = $('#status');
    const hintEl = $('#folderHint');
    if (text) {
      statusEl.textContent = text;
      statusEl.className = 'status' + (kind ? ' ' + kind : '');
      statusEl.classList.remove('hidden');
      hintEl.classList.add('hidden');
    } else {
      statusEl.textContent = '';
      statusEl.className = 'status hidden';
      hintEl.classList.remove('hidden');
    }
  }

  function resetRemoveConfirm() {
    confirmingRemove = false;
    if (removeConfirmTimer) {
      clearTimeout(removeConfirmTimer);
      removeConfirmTimer = null;
    }
    const btn = $('#removeBookmark');
    if (btn) {
      btn.classList.remove('confirming');
      btn.textContent = '移除';
    }
  }

  function currentBookmark() {
    return existing.find((node) => node.parentId === selectedId)
      || existing.find((node) => node.id === bookmarkId)
      || existing[0]
      || null;
  }

  function isBookmarkWritable(bookmark) {
    return !!bookmark && !bookmark.unmodifiable && byId.has(bookmark.parentId);
  }

  function isSearchMode() {
    return $('#folderSearch').value.trim().length > 0;
  }

  function isCreatingFolder() {
    return !$('#newFolderPanel').classList.contains('hidden');
  }

  function primaryHasChildren() {
    return !!(primaryRoot && (childrenMap.get(primaryRoot.id) || []).length > 0);
  }

  function getAncestors(id) {
    const chain = [];
    let cur = byId.get(id);
    const guard = new Set();
    while (cur && !guard.has(cur.id)) {
      guard.add(cur.id);
      chain.unshift(cur);
      cur = byId.get(cur.parentId);
    }
    return chain;
  }

  function syncLeftForFolder(folderId) {
    if (!byId.has(folderId)) return;
    const chain = getAncestors(folderId);
    if (!chain.length) return;

    if (primaryHasChildren()) {
      const root = chain[0];
      if (root.id === primaryRoot.id) {
        if (chain.length === 1) {
          activeLeftId = primaryRoot.id;
          rightParentId = primaryRoot.id;
          activePane = 'left';
        } else if (chain.length === 2) {
          activeLeftId = chain[1].id;
          rightParentId = chain[1].id;
          activePane = 'left';
        } else {
          activeLeftId = chain[1].id;
          rightParentId = chain[chain.length - 2].id;
          activePane = 'right';
        }
      } else {
        activeLeftId = root.id;
        if (chain.length === 1) {
          rightParentId = root.id;
          activePane = 'left';
        } else {
          rightParentId = chain[chain.length - 2].id;
          activePane = 'right';
        }
      }
    } else {
      const root = chain[0];
      activeLeftId = root.id;
      if (chain.length === 1) {
        rightParentId = root.id;
        activePane = 'left';
      } else {
        rightParentId = chain[chain.length - 2].id;
        activePane = 'right';
      }
    }
  }

  function updateDestinationFooter() {
    const folder = byId.get(selectedId);
    const bookmark = currentBookmark();
    const isMoving = !!(bookmark && folder && bookmark.parentId !== folder.id);
    $('#destPrefix').textContent = isMoving ? '移至' : '存入';
    const pathText = folder ? folder.path.join(' › ') : '请选择保存文件夹';
    $('#destPath').textContent = pathText;
    $('#destPath').title = folder ? folder.path.join(' / ') : '';

    if (isSearchMode()) {
      $('#folderHint').textContent = '↑↓ 选结果 · Enter 立即保存 · Esc 清空搜索';
    } else {
      $('#folderHint').textContent = '↑↓←→ 导航 · / 搜索 · Enter 保存 · Esc 关闭';
    }
  }

  function syncControls() {
    const creating = isCreatingFolder();
    const locked = busy || saved;
    const hasValidSelection = !!selectedId && byId.has(selectedId) && (!isSearchMode() || searchMatches.length > 0);
    const bookmark = currentBookmark();
    const canRemove = !!bookmark && isBookmarkWritable(bookmark);

    $('#saveBookmark').disabled = locked || !ready || !hasValidSelection || creating;
    $('#toggleNewFolder').disabled = locked || !ready || !folders.length;
    $('#toggleNewFolder').setAttribute('aria-expanded', String(creating));

    if (saved) {
      $('#saveBookmark').textContent = '已保存 ✓';
    } else if (busy) {
      $('#saveBookmark').textContent = '处理中…';
    } else if (bookmark) {
      $('#saveBookmark').textContent = bookmark.parentId === selectedId ? '保存修改 ↵' : '移动书签 ↵';
    } else {
      $('#saveBookmark').textContent = '保存书签 ↵';
    }

    const removeBtn = $('#removeBookmark');
    removeBtn.classList.toggle('hidden', !canRemove || saved);
    removeBtn.disabled = locked || !ready;

    $('#bookmarkForm').querySelectorAll('input, select').forEach((el) => {
      el.disabled = locked;
    });
    $('#createFolder').disabled = locked;
    $('#cancelNewFolder').disabled = locked;
    $('#locateExisting').disabled = locked;
    $('#saveHerePill').disabled = locked;
    $('#leftRootHead').disabled = locked;
    document.querySelectorAll('#leftList button, #rightGrid button, #searchList button, #recentFolders button').forEach((btn) => {
      btn.disabled = locked;
    });

    updateDestinationFooter();
  }

  function renderRecents() {
    const box = $('#recentFolders');
    box.textContent = '';
    const recentList = recents.map((id) => byId.get(id)).filter(Boolean).slice(0, 5);
    box.classList.toggle('hidden', !recentList.length);
    if (!recentList.length) return;

    const label = document.createElement('span');
    label.className = 'recents-label';
    label.appendChild(createSvg('clock'));
    label.appendChild(document.createTextNode('最近'));
    box.appendChild(label);

    recentList.forEach((folder) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'recent-chip' + (folder.id === selectedId ? ' active' : '');
      btn.dataset.folderId = folder.id;
      btn.title = folder.path.join(' / ');
      if (folder.id === selectedId) {
        const dot = document.createElement('span');
        dot.className = 'recent-dot';
        btn.appendChild(dot);
      }
      const text = document.createElement('span');
      text.className = 'recent-chip-text';
      text.textContent = folder.title || '未命名文件夹';
      btn.appendChild(text);
      btn.addEventListener('click', () => {
        if (busy || saved) return;
        resetRemoveConfirm();
        $('#folderSearch').value = '';
        selectedId = folder.id;
        syncLeftForFolder(folder.id);
        renderAll({ scroll: true });
      });
      box.appendChild(btn);
    });
  }

  function renderLeftPane(scroll = false) {
    const rootHead = $('#leftRootHead');
    const plainHead = $('#leftPlainHead');
    const list = $('#leftList');
    list.textContent = '';
    leftNavIds = [];

    const existingParentIds = new Set(existing.map((b) => b.parentId));

    if (primaryHasChildren()) {
      rootHead.classList.remove('hidden');
      plainHead.classList.add('hidden');
      rootHead.textContent = '';
      rootHead.classList.toggle('active', activeLeftId === primaryRoot.id);
      rootHead.dataset.folderId = primaryRoot.id;
      const nameSpan = document.createElement('span');
      nameSpan.textContent = primaryRoot.title || '书签栏';
      const countSpan = document.createElement('span');
      countSpan.className = 'pane-count';
      countSpan.textContent = String(primaryRoot.bookmarkCount);
      rootHead.append(nameSpan, countSpan);
      leftNavIds.push(primaryRoot.id);

      const primaryChildren = childrenMap.get(primaryRoot.id) || [];
      primaryChildren.forEach((folder) => {
        leftNavIds.push(folder.id);
        list.appendChild(buildLeftRow(folder, false, existingParentIds.has(folder.id)));
      });

      const otherRoots = roots.filter((r) => r.id !== primaryRoot.id);
      if (otherRoots.length) {
        const div = document.createElement('div');
        div.className = 'l-divider';
        list.appendChild(div);
        otherRoots.forEach((folder) => {
          leftNavIds.push(folder.id);
          list.appendChild(buildLeftRow(folder, true, existingParentIds.has(folder.id)));
        });
      }
    } else {
      rootHead.classList.add('hidden');
      plainHead.classList.remove('hidden');
      const total = roots.reduce((sum, r) => sum + r.bookmarkCount, 0);
      $('#leftTotalCount').textContent = String(total);
      roots.forEach((folder, idx) => {
        leftNavIds.push(folder.id);
        list.appendChild(buildLeftRow(folder, idx > 0, existingParentIds.has(folder.id)));
      });
    }

    if (scroll) {
      const activeEl = list.querySelector('.l-row.active');
      if (activeEl) activeEl.scrollIntoView({ block: 'nearest' });
    }
  }

  function buildLeftRow(folder, isOther, isCurrentLocation) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'l-row' + (activeLeftId === folder.id ? ' active' : '') + (isOther ? ' is-other' : '');
    row.dataset.folderId = folder.id;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(activeLeftId === folder.id));
    row.title = folder.path.join(' / ');

    const ico = document.createElement('span');
    ico.className = 'f-ico';
    ico.appendChild(createSvg('folder'));

    const name = document.createElement('span');
    name.className = 'l-name';
    name.textContent = folder.title || '未命名文件夹';

    const cnt = document.createElement('span');
    cnt.className = 'l-cnt';
    cnt.textContent = String(folder.bookmarkCount);

    row.append(ico, name);
    if (isCurrentLocation) {
      const tag = document.createElement('span');
      tag.className = 'current-pill';
      tag.textContent = '原位';
      row.appendChild(tag);
    }
    row.appendChild(cnt);

    const subCount = (childrenMap.get(folder.id) || []).length;
    if (subCount > 0) {
      const chev = document.createElement('span');
      chev.className = 'l-chev';
      chev.appendChild(createSvg('chevron'));
      row.appendChild(chev);
    }

    row.addEventListener('click', () => {
      if (busy || saved) return;
      resetRemoveConfirm();
      activeLeftId = folder.id;
      rightParentId = folder.id;
      selectedId = folder.id;
      activePane = 'left';
      renderAll();
    });

    return row;
  }

  function renderRightPane(scroll = false) {
    const parent = byId.get(rightParentId) || byId.get(activeLeftId) || folders[0] || null;
    const crumbNav = $('#rightBreadcrumb');
    const saveHere = $('#saveHerePill');
    const grid = $('#rightGrid');
    crumbNav.textContent = '';
    grid.textContent = '';

    if (!parent) {
      saveHere.classList.add('hidden');
      const empty = document.createElement('p');
      empty.className = 'folder-empty';
      empty.textContent = '没有可用的书签文件夹。';
      grid.appendChild(empty);
      return;
    }

    rightParentId = parent.id;
    const subFolders = childrenMap.get(parent.id) || [];
    const chain = getAncestors(parent.id);

    chain.forEach((node, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'crumb-sep';
        sep.textContent = '/';
        crumbNav.appendChild(sep);
      }
      if (idx < chain.length - 1) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'crumb-btn';
        btn.textContent = node.title || '未命名';
        btn.title = node.path.join(' / ');
        btn.addEventListener('click', () => {
          if (busy || saved) return;
          resetRemoveConfirm();
          rightParentId = node.id;
          selectedId = node.id;
          if (leftNavIds.includes(node.id)) activeLeftId = node.id;
          renderAll();
        });
        crumbNav.appendChild(btn);
      } else {
        const cur = document.createElement('span');
        cur.className = 'crumb-current';
        cur.textContent = node.title || '未命名';
        cur.title = node.path.join(' / ');
        crumbNav.appendChild(cur);
      }
    });

    const countTag = document.createElement('span');
    countTag.className = 'crumb-count';
    countTag.textContent = '(' + subFolders.length + ' 个子文件夹)';
    crumbNav.appendChild(countTag);

    saveHere.classList.remove('hidden');
    const isParentSelected = selectedId === parent.id;
    saveHere.classList.toggle('active', isParentSelected);
    saveHere.textContent = (isParentSelected ? '✓ 存入「' : '直接存入「') + (parent.title || '当前目录') + '」';
    saveHere.title = '保存到 ' + parent.path.join(' / ');

    const existingParentIds = new Set(existing.map((b) => b.parentId));

    if (!subFolders.length) {
      const leaf = document.createElement('div');
      leaf.className = 'empty-leaf-card';
      leaf.appendChild(document.createTextNode('暂无子文件夹，将直接存入「'));
      const strong = document.createElement('strong');
      strong.textContent = parent.title || '当前目录';
      leaf.appendChild(strong);
      leaf.appendChild(document.createTextNode('」'));
      grid.appendChild(leaf);
    } else {
      subFolders.forEach((folder) => {
        const card = document.createElement('div');
        const isSelected = folder.id === selectedId;
        const childFolders = childrenMap.get(folder.id) || [];
        const isCurrentLoc = existingParentIds.has(folder.id);

        card.className = 'f-card' + (isSelected ? ' selected' : '');
        card.dataset.folderId = folder.id;
        card.setAttribute('role', 'option');
        card.setAttribute('aria-selected', String(isSelected));
        card.tabIndex = isSelected ? 0 : -1;
        card.title = folder.path.join(' / ');

        const ico = document.createElement('span');
        ico.className = 'f-card-ico';
        ico.appendChild(createSvg('folder'));

        const info = document.createElement('div');
        info.className = 'f-card-info';

        const titleRow = document.createElement('div');
        titleRow.className = 'f-card-title-row';

        const title = document.createElement('span');
        title.className = 'f-card-title';
        title.textContent = folder.title || '未命名文件夹';
        titleRow.appendChild(title);

        if (isCurrentLoc) {
          const pill = document.createElement('span');
          pill.className = 'current-pill';
          pill.textContent = '当前所在';
          titleRow.appendChild(pill);
        }

        const meta = document.createElement('span');
        meta.className = 'f-card-meta';
        meta.textContent = folder.bookmarkCount + ' 个书签' + (childFolders.length ? ' · ' + childFolders.length + ' 子目录' : '');

        info.append(titleRow, meta);
        card.append(ico, info);

        if (isSelected) {
          const check = document.createElement('span');
          check.className = 'f-card-check';
          check.appendChild(createSvg('check'));
          card.appendChild(check);
        }

        if (childFolders.length > 0) {
          const subBtn = document.createElement('button');
          subBtn.type = 'button';
          subBtn.className = 'f-card-sub';
          subBtn.title = '进入「' + folder.title + '」子目录';
          subBtn.setAttribute('aria-label', '进入' + folder.title + '子目录');
          subBtn.appendChild(createSvg('chevron'));
          subBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            if (busy || saved) return;
            resetRemoveConfirm();
            rightParentId = folder.id;
            selectedId = folder.id;
            activePane = 'right';
            renderAll();
          });
          card.appendChild(subBtn);
        }

        card.addEventListener('click', () => {
          if (busy || saved) return;
          resetRemoveConfirm();
          selectedId = folder.id;
          activePane = 'right';
          renderAll();
        });

        card.addEventListener('dblclick', () => {
          if (busy || saved || !childFolders.length) return;
          resetRemoveConfirm();
          rightParentId = folder.id;
          selectedId = folder.id;
          activePane = 'right';
          renderAll();
        });

        grid.appendChild(card);
      });
    }

    const ghostBtn = document.createElement('button');
    ghostBtn.type = 'button';
    ghostBtn.className = 'f-card ghost';
    ghostBtn.id = 'ghostCreateFolder';
    ghostBtn.appendChild(createSvg('plus'));
    ghostBtn.appendChild(document.createTextNode('在「' + (parent.title || '当前目录') + '」下新建子文件夹'));
    ghostBtn.addEventListener('click', () => {
      if (busy || saved) return;
      openNewFolderBar(parent.id);
    });
    grid.appendChild(ghostBtn);

    if (scroll) {
      const sel = grid.querySelector('.f-card.selected');
      if (sel) sel.scrollIntoView({ block: 'nearest' });
    }
  }

  function renderSearchResults({ searchChanged = false, scroll = false } = {}) {
    const query = $('#folderSearch').value.trim();
    const found = GG.QuickBookmark.orderedFolders(folders, recents, query);
    searchMatches = found.slice(0, 300);

    if (searchChanged && searchMatches.length) {
      selectedId = searchMatches[0].id;
    } else if (searchMatches.length && !searchMatches.some((f) => f.id === selectedId)) {
      selectedId = searchMatches[0].id;
    }

    const countEl = $('#searchCount');
    countEl.textContent = found.length + ' 项匹配';
    countEl.classList.remove('hidden');

    $('#searchHeaderLabel').textContent = found.length > 300
      ? '搜索结果（显示前 300 项，请增加关键词）'
      : '搜索结果（按最近使用优先排序）';

    const list = $('#searchList');
    list.textContent = '';

    if (!searchMatches.length) {
      const empty = document.createElement('p');
      empty.className = 'folder-empty';
      empty.textContent = '没有匹配的文件夹，可清空搜索或点击「+ 新建文件夹」。';
      list.appendChild(empty);
      return;
    }

    const recentSet = new Set(recents.slice(0, 5));
    const existingParentIds = new Set(existing.map((b) => b.parentId));

    searchMatches.forEach((folder, index) => {
      const row = document.createElement('button');
      row.type = 'button';
      const isSelected = folder.id === selectedId;
      row.className = 'sr-row' + (isSelected ? ' selected' : '');
      row.id = 'sr-row-' + index;
      row.dataset.folderId = folder.id;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(isSelected));
      row.title = folder.path.join(' / ');

      const ico = document.createElement('span');
      ico.className = 'f-card-ico';
      ico.appendChild(createSvg('folder'));

      const info = document.createElement('div');
      info.className = 'sr-info';

      const title = document.createElement('div');
      title.className = 'sr-title';
      appendHighlightedText(title, folder.title || '未命名文件夹', query);

      const pathEl = document.createElement('div');
      pathEl.className = 'sr-path';
      appendHighlightedText(pathEl, folder.path.join(' / '), query);

      info.append(title, pathEl);

      const tags = document.createElement('div');
      tags.className = 'sr-tags';

      if (existingParentIds.has(folder.id)) {
        const cur = document.createElement('span');
        cur.className = 'current-pill';
        cur.textContent = '当前所在';
        tags.appendChild(cur);
      }

      if (recentSet.has(folder.id)) {
        const rec = document.createElement('span');
        rec.className = 'sr-recent-tag';
        rec.textContent = '最近常用';
        tags.appendChild(rec);
      }

      const cnt = document.createElement('span');
      cnt.className = 'sr-count';
      cnt.textContent = String(folder.bookmarkCount);
      tags.appendChild(cnt);

      row.append(ico, info, tags);

      row.addEventListener('click', () => {
        if (busy || saved) return;
        resetRemoveConfirm();
        selectedId = folder.id;
        syncLeftForFolder(folder.id);
        renderAll();
      });

      row.addEventListener('dblclick', () => {
        if (busy || saved) return;
        selectedId = folder.id;
        $('#bookmarkForm').requestSubmit();
      });

      list.appendChild(row);
    });

    if (scroll) {
      const sel = list.querySelector('.sr-row.selected');
      if (sel) sel.scrollIntoView({ block: 'nearest' });
    }
  }

  function renderAll({ searchChanged = false, scroll = false } = {}) {
    const searching = isSearchMode();
    $('#millerBody').classList.toggle('hidden', searching);
    $('#searchBody').classList.toggle('hidden', !searching);
    $('#clearSearch').classList.toggle('hidden', !searching);
    $('#searchKbd').classList.toggle('hidden', searching);
    if (!searching) $('#searchCount').classList.add('hidden');

    renderRecents();
    if (searching) {
      renderSearchResults({ searchChanged, scroll });
    } else {
      renderLeftPane(scroll);
      renderRightPane(scroll);
    }

    if (isCreatingFolder()) updateNewFolderTargetLabel();
    syncControls();
  }

  function updateNewFolderTargetLabel() {
    const parent = byId.get(createParentId) || byId.get(selectedId) || byId.get(rightParentId) || folders[0];
    if (parent) {
      createParentId = parent.id;
      $('#newFolderTarget').textContent = '新建于「' + parent.path.join(' / ') + '」';
      $('#newFolderTarget').title = parent.path.join(' / ');
    } else {
      $('#newFolderTarget').textContent = '新建文件夹';
    }
  }

  function openNewFolderBar(parentId) {
    if (busy || saved || !folders.length) return;
    createParentId = (parentId && byId.has(parentId)) ? parentId : (selectedId && byId.has(selectedId) ? selectedId : rightParentId);
    updateNewFolderTargetLabel();
    $('#newFolderPanel').classList.remove('hidden');
    if (!$('#newFolderName').value.trim() && isSearchMode()) {
      $('#newFolderName').value = $('#folderSearch').value.trim();
    }
    syncControls();
    $('#newFolderName').focus();
    $('#newFolderName').select();
  }

  function closeNewFolderBar(refocusSearch = true) {
    $('#newFolderPanel').classList.add('hidden');
    syncControls();
    if (refocusSearch && !busy && !saved) $('#folderSearch').focus();
  }

  function locateExisting() {
    const bookmark = existing.find((node) => node.id === bookmarkId) || existing[0];
    if (!bookmark) return;
    resetRemoveConfirm();
    $('#folderSearch').value = '';
    if (byId.has(bookmark.parentId)) {
      selectedId = bookmark.parentId;
      syncLeftForFolder(selectedId);
      renderAll({ scroll: true });
    } else {
      setStatus('原位置为只读文件夹：' + bookmark.folderPath.join(' / '), 'warning');
    }
  }

  function showExisting({ locate = false, useTitle = false } = {}) {
    existing = GG.QuickBookmark.existingBookmarks(tree, $('#bookmarkUrl').value);
    bookmarkId = existing.find((node) => node.id === bookmarkId)?.id || existing[0]?.id || '';
    const original = existing.find((node) => node.id === bookmarkId) || null;

    $('#existingBadge').classList.toggle('hidden', !original);
    $('#existingBanner').classList.toggle('hidden', !original);

    if (original) {
      const readOnly = !isBookmarkWritable(original);
      $('#existingHint').textContent = readOnly
        ? '已收藏于只读目录 ' + original.folderPath.join(' / ') + '，无法修改或移动。'
        : '原收藏于 ' + original.folderPath.join(' / ') + '，改选目标后将移动原书签。'
          + (existing.length > 1 ? '（检测到历史重复项，本次不会新增副本）' : '');
      $('#locateExisting').classList.toggle('hidden', readOnly);
      if (useTitle && original.title) $('#bookmarkTitle').value = original.title;
      if (locate && !readOnly) locateExisting();
      else renderAll();
    } else {
      resetRemoveConfirm();
      $('#existingHint').textContent = '';
      renderAll();
    }
  }

  async function loadFolders() {
    tree = await GG.api.bookmarks.getTree();
    folders = GG.QuickBookmark.folders(tree);
    byId = new Map(folders.map((folder) => [folder.id, folder]));
    childrenMap = new Map();
    folders.forEach((folder) => {
      if (!childrenMap.has(folder.parentId)) childrenMap.set(folder.parentId, []);
      childrenMap.get(folder.parentId).push(folder);
    });
    roots = folders.filter((folder) => !byId.has(folder.parentId));
    primaryRoot = roots.find((folder) => folder.folderType === 'bookmarks-bar' || folder.id === '1') || roots[0] || null;
  }

  async function save(event) {
    event.preventDefault();
    if (busy || !ready || saved) return;
    if (isCreatingFolder()) {
      setStatus('请先完成新建文件夹，或点击取消。', 'error');
      return;
    }
    if (!selectedId || !byId.has(selectedId) || (isSearchMode() && !searchMatches.length)) {
      setStatus('请先选择保存文件夹，或新建一个文件夹。', 'error');
      return;
    }
    busy = true;
    resetRemoveConfirm();
    syncControls();
    setStatus('');
    try {
      const result = await GG.QuickBookmark.save({
        title: $('#bookmarkTitle').value,
        url: $('#bookmarkUrl').value,
        folderId: selectedId,
        cardId: $('#targetCard').value,
        bookmarkId
      });
      saved = true;
      if (result.warnings.length) {
        setStatus(result.warnings.join(' '), 'warning');
      } else {
        const verb = result.moved ? '已移动原书签' : result.reused ? '已更新收藏' : '已保存书签';
        const cardNote = $('#targetCard').value ? '，已加入自选卡片' : '';
        setStatus(verb + ' · ' + result.folder.path.join(' / ') + cardNote, 'success');
      }
    } catch (error) {
      setStatus(error.message || '保存失败，请重试。', 'error');
    } finally {
      busy = false;
      syncControls();
    }
  }

  async function removeCurrentBookmark() {
    if (busy || !ready || saved) return;
    const bookmark = currentBookmark();
    if (!bookmark || !isBookmarkWritable(bookmark)) return;
    if (!confirmingRemove) {
      confirmingRemove = true;
      const btn = $('#removeBookmark');
      btn.classList.add('confirming');
      btn.textContent = '确认移除？';
      removeConfirmTimer = setTimeout(resetRemoveConfirm, 4000);
      return;
    }
    resetRemoveConfirm();
    busy = true;
    syncControls();
    setStatus('');
    try {
      const result = await GG.QuickBookmark.remove(bookmark.id);
      await loadFolders();
      showExisting({ locate: false, useTitle: false });
      if (result.warnings.length) {
        setStatus(result.warnings.join(' '), 'warning');
      } else {
        setStatus('已移除收藏，可重新选择目录保存或按 Esc 关闭。', 'success');
      }
    } catch (error) {
      setStatus(error.message || '移除失败，请重试。', 'error');
    } finally {
      busy = false;
      syncControls();
    }
  }

  async function createFolder() {
    const parentId = createParentId || selectedId || rightParentId;
    if (busy || saved || !parentId) return;
    busy = true;
    let created = false;
    syncControls();
    setStatus('');
    try {
      const folder = await GG.QuickBookmark.createFolder(parentId, $('#newFolderName').value);
      const existed = byId.has(folder.id);
      await loadFolders();
      selectedId = folder.id;
      syncLeftForFolder(folder.id);
      $('#folderSearch').value = '';
      $('#newFolderName').value = '';
      $('#newFolderPanel').classList.add('hidden');
      renderAll({ scroll: true });
      setStatus((existed ? '已存在同名文件夹，已选中「' : '已创建并选中「') + folder.title + '」', 'success');
      created = true;
    } catch (error) {
      setStatus(error.message || '新建失败，请重试。', 'error');
    } finally {
      busy = false;
      syncControls();
      if (created) $('#folderSearch').focus();
    }
  }

  function handleArrowNavigation(key) {
    if (isSearchMode()) {
      if (!searchMatches.length || (key !== 'ArrowDown' && key !== 'ArrowUp')) return;
      const idx = searchMatches.findIndex((f) => f.id === selectedId);
      const next = idx < 0 ? 0 : (idx + (key === 'ArrowDown' ? 1 : -1) + searchMatches.length) % searchMatches.length;
      selectedId = searchMatches[next].id;
      syncLeftForFolder(selectedId);
      renderSearchResults({ scroll: true });
      syncControls();
      return;
    }

    if (!leftNavIds.length) return;
    resetRemoveConfirm();

    if (key === 'ArrowRight') {
      if (activePane === 'left') {
        const subs = childrenMap.get(rightParentId) || [];
        if (subs.length) {
          activePane = 'right';
          if (!subs.some((s) => s.id === selectedId)) selectedId = subs[0].id;
          renderAll({ scroll: true });
        }
      } else {
        const subs = childrenMap.get(selectedId) || [];
        if (subs.length && selectedId !== rightParentId) {
          rightParentId = selectedId;
          selectedId = subs[0].id;
          renderAll({ scroll: true });
        }
      }
      return;
    }

    if (key === 'ArrowLeft') {
      if (activePane === 'right') {
        if (rightParentId && rightParentId !== activeLeftId) {
          const prevParent = rightParentId;
          const parentFolder = byId.get(rightParentId);
          if (parentFolder && byId.has(parentFolder.parentId)) {
            rightParentId = parentFolder.parentId;
            selectedId = prevParent;
            renderAll({ scroll: true });
            return;
          }
        }
        activePane = 'left';
        selectedId = activeLeftId;
        renderAll({ scroll: true });
      }
      return;
    }

    if (key === 'ArrowDown' || key === 'ArrowUp') {
      const delta = key === 'ArrowDown' ? 1 : -1;
      if (activePane === 'left') {
        const idx = leftNavIds.indexOf(activeLeftId);
        const nextIdx = idx < 0 ? 0 : (idx + delta + leftNavIds.length) % leftNavIds.length;
        const nextId = leftNavIds[nextIdx];
        activeLeftId = nextId;
        rightParentId = nextId;
        selectedId = nextId;
        renderAll({ scroll: true });
      } else {
        const subs = childrenMap.get(rightParentId) || [];
        if (!subs.length) {
          activePane = 'left';
          handleArrowNavigation(key);
          return;
        }
        const idx = subs.findIndex((f) => f.id === selectedId);
        const nextIdx = idx < 0 ? 0 : (idx + delta + subs.length) % subs.length;
        selectedId = subs[nextIdx].id;
        renderAll({ scroll: true });
      }
    }
  }

  function handleGlobalKeydown(event) {
    if (event.isComposing || event.keyCode === 229) return;
    const target = event.target;
    const isTextInput = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');

    if (event.key === '/' && !isTextInput && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      $('#folderSearch').focus();
      $('#folderSearch').select();
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      if (confirmingRemove) {
        resetRemoveConfirm();
        return;
      }
      if (target === $('#bookmarkTitle') || target === $('#bookmarkUrl')) {
        target.blur();
        return;
      }
      if (isCreatingFolder()) {
        closeNewFolderBar(true);
        return;
      }
      if (isSearchMode()) {
        $('#folderSearch').value = '';
        renderAll({ scroll: true });
        $('#folderSearch').focus();
        return;
      }
      if (!busy && !saved && rightParentId && activeLeftId && rightParentId !== activeLeftId) {
        const prevParent = rightParentId;
        const cur = byId.get(rightParentId);
        if (cur && byId.has(cur.parentId)) {
          rightParentId = cur.parentId;
          selectedId = prevParent;
          renderAll({ scroll: true });
          return;
        }
      }
      window.close();
      return;
    }

    if (busy || saved) return;

    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
      if (target === $('#bookmarkTitle') || target === $('#bookmarkUrl') || target === $('#newFolderName') || target === $('#targetCard')) {
        return;
      }
      if (target === $('#folderSearch') && $('#folderSearch').value && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        return;
      }
      event.preventDefault();
      handleArrowNavigation(event.key);
      return;
    }

    if (event.key === 'Enter') {
      if (target === $('#newFolderName')) {
        event.preventDefault();
        createFolder();
        return;
      }
      if (target && target.tagName === 'BUTTON' && target.type === 'button') {
        return;
      }
      if (target === $('#folderSearch') || target === document.body || (target && target.closest && (target.closest('#millerBody') || target.closest('#searchBody')))) {
        event.preventDefault();
        $('#bookmarkForm').requestSubmit();
      }
    }
  }

  async function init() {
    $('#bookmarkForm').addEventListener('submit', save);
    $('#bookmarkForm').addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.isComposing || event.keyCode === 229)) event.preventDefault();
    });
    document.addEventListener('keydown', handleGlobalKeydown);

    $('#bookmarkUrl').addEventListener('input', () => {
      const found = GG.QuickBookmark.existingBookmarks(tree, $('#bookmarkUrl').value);
      showExisting({ locate: found.length > 0, useTitle: false });
    });

    $('#locateExisting').addEventListener('click', locateExisting);
    $('#removeBookmark').addEventListener('click', removeCurrentBookmark);

    $('#folderSearch').addEventListener('input', () => {
      renderAll({ searchChanged: true, scroll: true });
    });

    $('#clearSearch').addEventListener('click', () => {
      $('#folderSearch').value = '';
      renderAll({ scroll: true });
      $('#folderSearch').focus();
    });

    $('#leftRootHead').addEventListener('click', () => {
      if (busy || saved || !primaryRoot) return;
      resetRemoveConfirm();
      activeLeftId = primaryRoot.id;
      rightParentId = primaryRoot.id;
      selectedId = primaryRoot.id;
      activePane = 'left';
      renderAll();
    });

    $('#saveHerePill').addEventListener('click', () => {
      if (busy || saved || !rightParentId) return;
      resetRemoveConfirm();
      selectedId = rightParentId;
      renderAll();
    });

    $('#toggleNewFolder').addEventListener('click', () => {
      if (isCreatingFolder()) closeNewFolderBar(true);
      else openNewFolderBar(selectedId || rightParentId);
    });

    $('#createFolder').addEventListener('click', createFolder);
    $('#cancelNewFolder').addEventListener('click', () => closeNewFolderBar(true));

    $('#openHome').addEventListener('click', () => {
      GG.api.tabs.create({ url: GG.api.runtime.getURL('pages/newtab/newtab.html') });
    });

    try {
      const [stored, tabs] = await Promise.all([
        GG.api.storage.get(['settings', 'apps', 'categories', GG.QuickBookmark.RECENTS_KEY]),
        GG.api.tabs.query({ active: true, currentWindow: true }),
        loadFolders()
      ]);

      const settings = stored.settings || {};
      document.documentElement.dataset.theme = settings.theme || 'dark';
      if (/^#[\da-f]{6}$/i.test(settings.accentColor || '')) {
        document.documentElement.style.setProperty('--accent', settings.accentColor);
      }

      recents = Array.isArray(stored[GG.QuickBookmark.RECENTS_KEY]) ? stored[GG.QuickBookmark.RECENTS_KEY] : [];

      const current = tabs[0];
      if (current) {
        $('#bookmarkTitle').value = current.title || '';
        setFavicon(current.favIconUrl || '');
        try {
          $('#bookmarkUrl').value = GG.QuickBookmark.validateUrl(current.url || '');
        } catch (_) {
          setStatus('当前页面无法自动收藏，请填写要保存的网址。', 'warning');
        }
      } else {
        setFavicon('');
        setStatus('未能读取当前网页，请填写名称和网址。', 'warning');
      }

      selectedId = recents.find((id) => byId.has(id))
        || (primaryRoot ? primaryRoot.id : null)
        || folders[0]?.id
        || null;

      if (selectedId) syncLeftForFolder(selectedId);

      const cards = (stored.apps || []).filter(GG.CardBookmarks.isSelection);
      cards.forEach((app) => {
        const category = (stored.categories || []).find((item) => item.id === app.categoryId);
        const option = document.createElement('option');
        option.value = app.id;
        option.textContent = (category ? category.name + ' / ' : '') + (app.title || '未命名卡片');
        $('#targetCard').appendChild(option);
      });
      $('#cardChoice').classList.toggle('hidden', !cards.length);

      ready = true;
      showExisting({ locate: true, useTitle: true });
      if (!folders.length) setStatus('没有可写入的书签文件夹。', 'error');
      $('#folderSearch').focus();
    } catch (error) {
      setStatus('读取失败：' + error.message + '。请关闭面板后重试。', 'error');
    }
    syncControls();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
