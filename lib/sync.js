/* GG Bookmark - 同步引擎（WebDAV）
 * 上传/下载的配置文件格式与导入导出完全一致。
 * 该模块在 background 与页面中均加载，因此可在无界面时通过 alarm 触发同步。
 *
 * 同步策略：
 *  - direction: both（双向，默认）| up（仅上传）| down（仅下载）
 *  - 双向同步时先探测远端 HEAD（Last-Modified / Content-Length），结合本地记录的
 *    lastRemoteModified / lastLocalChangeAt / lastSyncAt 判定本地较新 / 远端较新 / 冲突。
 *  - 发生冲突或大幅覆盖（>20% 书签变更）时，自动同步一律跳过并在状态栏提示用户；
 *    手动同步可通过 resolve（'local'|'remote'）指定解决方向。
 *  - 同步下载会把远端当作当前同步源做“合并”：当本地与上次同步基线完全一致时，
 *    删除本地多余的书签/文件夹，使删除操作也能从一台机器传播到另一台；
 *    手动导入、版本恢复和没有同步基线的首次下载仍保持“只增不删”，避免误删。
 */
(function () {
  'use strict';
  const _root = (typeof window !== 'undefined' ? window : self);
  _root.GG = _root.GG || {};
  const GG = _root.GG;

  const SYNC_ALARM = 'gg-sync-interval';
  const SYNC_STATE_KEY = 'syncState';
  // Page imports, manual sync and the service worker all mutate the same profile.
  function withSyncLock(action) {
    return navigator.locks.request('gg-bookmark-sync', action);
  }
  // 版本化备份保留策略：
  //  - 当天备份保留最新 VERSIONS_KEEP_PER_DAY 个
  //  - 历史每天保留该天最后一次上传的 1 个快照，共保留最近 VERSIONS_KEEP_DAYS 份（不论相隔几天）
  //  合计最多 VERSIONS_KEEP_PER_DAY + VERSIONS_KEEP_DAYS 个。
  const VERSIONS_KEEP_PER_DAY = 3;   // 当天保留的版本份数
  const VERSIONS_KEEP_DAYS = 5;      // 历史每天保留最后 1 个，共保留的每日快照份数
  const CONFLICT_THRESHOLD = 0.2;   // 覆盖变更超过 20% 书签时需要用户确认
  // This lock disappears automatically when a restoring tab or worker exits.
  const RESTORE_LOCK = 'gg-bookmark-restore';
  async function isRestoring() {
    const { held } = await navigator.locks.query();
    return held.some(lock => lock.name === RESTORE_LOCK);
  }

  // 远端配置期望的书签/文件夹集合（按路径 + 标题 + URL 定位），供同步合并判断删除项。
  function collectRemoteSets(trees) {
    const folderPaths = new Set();
    const bookmarkKeys = new Set();
    function walk(nodes, prefix) {
      (nodes || []).forEach((c) => {
        const isFolder = c.type ? c.type === 'folder' : !c.url;
        if (isFolder) {
          const p = prefix.concat(c.title || '');
          folderPaths.add(JSON.stringify(p));
          walk(c.children || [], p);
        } else if (c.url) {
          bookmarkKeys.add(JSON.stringify([prefix, c.title || c.url, c.url]));
        }
      });
    }
    (trees || []).forEach((sub) => {
      if (sub && sub.node) walk(sub.node.children || [], []);
    });
    return { folderPaths, bookmarkKeys };
  }
  // 快照整个浏览器的书签树（menu/toolbar/unfiled 三个容器及其全部子孙），用于完整备份与还原
  function snapshotBookmarks(roots) {
    if (!Array.isArray(roots[0]?.children) || !roots[0].children.some(c => c.type === 'folder')) throw new Error('无法读取完整书签树');
    const containers = roots[0].children;
    const subs = [];
    for (const c of containers) {
      if (c.type !== 'folder') continue;
      subs.push({ node: c, containerId: c.id, path: [] });
    }
    return subs;
  }
  function toolbarId(roots) {
    const folders = roots[0]?.children?.filter(n => n.type === 'folder') || [];
    const bar = folders.find(n => n.folderType === 'bookmarks-bar' || n.id === '1') ||
      folders.find(n => /书签栏|Bookmarks bar|Bookmarks Toolbar/i.test(n.title)) || folders[0];
    if (!bar) throw new Error('无法确定书签栏位置');
    return bar.id;
  }
  // When the destination is itself in the backup, merge its contents directly
  // into that destination. Other backed-up branches are imported as usual.
  function planRestore(trees, localRoots, requested, explicit = false) {
    function pathTo(nodes, path) {
      for (const n of nodes) {
        if (n.type !== 'folder') continue;
        const next = path.concat(n);
        if (n.id === target) return next;
        const found = pathTo(n.children || [], next);
        if (found) return found;
      }
    }
    const containers = localRoots[0]?.children || [];
    let target = requested || toolbarId(localRoots);
    let path = pathTo(containers, []);
    if (!path && explicit) throw new Error('所选导入目录已不存在');
    if (!path) {
      target = toolbarId(localRoots);
      path = pathTo(containers, []);
    }
    const plan = { trees, target, localTarget: path[path.length - 1] };
    if (path.length < 2) return plan;
    const container = trees.find(s => s.node.id === path[0].id || s.node.title === path[0].title);
    if (!container) return plan;
    let cursor = container.node;
    for (const part of path.slice(1)) {
      const matches = cursor.children.filter(n => n.type === 'folder' && n.title === part.title);
      cursor = matches.find(n => n.id === part.id) || (matches.length === 1 && matches[0]);
      if (!cursor) return plan;
    }
    const destination = cursor;
    function omit(nodes) {
      return nodes.filter(n => n !== destination).map(n =>
        n.type === 'folder' ? { ...n, children: omit(n.children) } : n);
    }
    const projected = trees.map(s => s === container
      ? { ...s, node: { ...s.node, children: omit(s.node.children).concat(destination.children) } }
      : s);
    return { ...plan, trees: projected, destinationId: destination.id };
  }

  async function recreateBookmarks(trees, root) {
    const folderIds = new Map(), bookmarkIds = new Map(), indexes = new Map();
    const key = n => JSON.stringify(n.type === 'folder' ? ['folder', n.title] : ['bookmark', n.title || n.url, n.url]);
    async function recreate(nodes, parentId) {
      if (!nodes.length) return;
      let index = indexes.get(parentId);
      if (!index) {
        index = new Map();
        for (const child of await GG.api.bookmarks.getChildren(parentId)) {
          if (!index.has(key(child))) index.set(key(child), child);
        }
        indexes.set(parentId, index);
      }
      for (const node of nodes) {
        const identity = key(node);
        let match = index.get(identity);
        if (!match) {
          const data = { parentId, title: node.title || node.url || '' };
          if (node.type !== 'folder') data.url = node.url;
          match = await GG.api.bookmarks.create(data);
          index.set(identity, match);
        }
        if (node.type === 'folder') {
          folderIds.set(node.id, match.id);
          await recreate(node.children, match.id);
        } else bookmarkIds.set(node.id, match.id);
      }
    }
    for (const sub of trees) {
      folderIds.set(sub.node.id, root);
      await recreate(sub.node.children, root);
    }
    return { folderIds, bookmarkIds };
  }
  // 同步合并：仅当远端是当前同步源时，删除本地在远端配置中不存在的书签/文件夹。
  async function reconcileBookmarks(trees, target) {
    const remote = collectRemoteSets(trees);
    const removals = [];
    async function collect(parentId, path) {
      for (const node of await GG.api.bookmarks.getChildren(parentId)) {
        if (node.type === 'folder') {
          const next = path.concat(node.title);
          if (remote.folderPaths.has(JSON.stringify(next))) await collect(node.id, next);
          else removals.push(node);
        } else if (!remote.bookmarkKeys.has(JSON.stringify([path, node.title || node.url, node.url]))) {
          removals.push(node);
        }
      }
    }
    await collect(target, []);
    for (const node of removals) {
      if (node.type === 'folder') await GG.api.bookmarks.removeTree(node.id);
      else await GG.api.bookmarks.remove(node.id);
    }
  }

  // ---------- 书签统计 / 指纹 ----------
  // 统计配置中书签与文件夹数量（书签数 / 文件夹数）
  function countBookmarksInConfig(cfg) {
    let bookmarkCount = 0;
    let folderCount = 0;
    function walk(node) {
      ((node && node.children) || []).forEach((c) => {
        const isFolder = c.type ? c.type === 'folder' : !c.url;
        if (isFolder) { folderCount++; walk(c); }
        else if (c.url) { bookmarkCount++; }
      });
    }
    ((cfg && cfg.bookmarks) || []).forEach((sub) => {
      if (sub && sub.node) {
        folderCount++; // 容器本身也算文件夹
        walk(sub.node);
      }
    });
    return { bookmarkCount, folderCount };
  }
  // 基于全部书签 url+title 的确定性指纹，用于判断本地内容是否发生过变化
  function fingerprintConfig(cfg) {
    const items = [];
    function walk(node, prefix) {
      ((node && node.children) || []).forEach((c) => {
        const isFolder = c.type ? c.type === 'folder' : !c.url;
        if (isFolder) walk(c, prefix + '/' + (c.title || ''));
        else if (c.url) items.push(prefix + '\n' + (c.title || '') + '\n' + c.url);
      });
    }
    ((cfg && cfg.bookmarks) || []).forEach((sub) => { if (sub && sub.node) walk(sub.node, ''); });
    items.sort();
    const str = items.join('\x01');
    let h1 = 5381, h2 = 52711;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = (((h1 << 5) + h1) ^ c) >>> 0;
      h2 = (((h2 << 5) + h2) ^ c) >>> 0;
    }
    return items.length.toString(36) + '-' + h1.toString(36) + h2.toString(36);
  }

  // ---------- 配置构建 / 应用（与导入导出格式一致） ----------
  // includeBookmarks: false 时不包含书签内容（仅同步设置与卡片配置）
  async function buildConfig(opts) {
    const includeBookmarks = !opts || opts.includeBookmarks !== false;
    const stored = await GG.api.storage.get(['apps', 'categories', 'orderByCat', 'activeCat', 'settings', 'pinned']);
    const cfg = { version: GG.VERSION, settings: Object.assign({}, (stored && stored.settings) || {}) };
    delete cfg.settings.sync;
    delete cfg.settings.bookmarkImportFolder;
    // 同步引擎自身的状态字段不写入配置文件
    delete cfg.settings.lastSyncAt;
    delete cfg.settings.lastLocalChangeAt;
    delete cfg.settings.lastRemoteModified;
    delete cfg.settings.lastRemoteETag;
    delete cfg.settings.lastRemoteHash;
    delete cfg.settings.configVersion;
    delete cfg.settings.lastSyncedFingerprint;
    // 自定义壁纸图片数据不写入同步配置：data URL（旧版）或 blob: 引用（IndexedDB，跨设备不可解析）
    const bg = (cfg.settings.backgroundImage || '').trim();
    if (bg.startsWith('data:') || bg.startsWith('blob:')) {
      delete cfg.settings.backgroundImage;
    }
    cfg.apps = stored.apps || [];
    const selections = cfg.apps.some(GG.CardBookmarks.isSelection);
    const tree = includeBookmarks || selections ? await GG.api.bookmarks.getTree() : null;
    if (selections) {
      cfg.apps = GG.CardBookmarks.snapshotApps(cfg.apps, tree);
    }
    cfg.categories = stored.categories || [];
    cfg.orderByCat = stored.orderByCat || {};
    cfg.activeCat = stored.activeCat || null;
    cfg.pinned = stored.pinned || [];
    cfg.bookmarks = includeBookmarks ? snapshotBookmarks(tree) : null;
    // 配置元数据：书签统计 / 内容指纹 / 版本号 / 导出时间
    const stats = countBookmarksInConfig(cfg);
    cfg.bookmarkCount = stats.bookmarkCount;
    cfg.folderCount = stats.folderCount;
    cfg.bookmarkFingerprint = includeBookmarks ? fingerprintConfig(cfg) : '';
    cfg.configVersion = (includeBookmarks && cfg.bookmarks) ? Date.now() : 0;
    cfg.exportedAt = Date.now();
    return cfg;
  }

  const isRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);

  function validateConfig(cfg, complete) {
    const invalid = () => { throw new Error('配置文件格式无效，未应用任何更改'); };
    if (!isRecord(cfg)) invalid();
    if (complete && (typeof cfg.version !== 'string' || !cfg.version || !isRecord(cfg.settings) || !Array.isArray(cfg.apps))) invalid();
    if (!['settings','apps','bookmarks','categories','pinned','orderByCat'].some(k => k in cfg)) invalid();
    for (const k of ['settings', 'orderByCat']) if (k in cfg && !isRecord(cfg[k])) invalid();
    for (const k of ['apps', 'categories', 'pinned']) {
      if (k in cfg && (!Array.isArray(cfg[k]) || !cfg[k].every(n => isRecord(n) && typeof n.id === 'string'))) invalid();
    }
    for (const card of cfg.apps || []) {
      if ('bookmarkRefs' in card && (!Array.isArray(card.bookmarkRefs) ||
        !card.bookmarkRefs.every(ref => isRecord(ref) && typeof ref.url === 'string'))) invalid();
    }
    for (const order of Object.values(cfg.orderByCat || {})) {
      if (!Array.isArray(order) || !order.every(n => isRecord(n) && typeof n.appId === 'string')) invalid();
    }
    function validNode(n) {
      if (!isRecord(n) || typeof n.title !== 'string') return false;
      if (n.type === 'bookmark') return typeof n.url === 'string' && !!n.url;
      return n.type === 'folder' && Array.isArray(n.children) && n.children.every(validNode);
    }
    if (cfg.bookmarks != null && (!Array.isArray(cfg.bookmarks) || !cfg.bookmarks.length ||
      !cfg.bookmarks.every(s => isRecord(s) && validNode(s.node) && s.node.type === 'folder'))) invalid();
    return cfg;
  }
  function parseConfig(text) {
    return validateConfig(JSON.parse(text), true);
  }

  async function applyConfigUnlocked(imported, opts = {}) {
    validateConfig(imported);
    const current = (await GG.api.storage.get('settings')).settings || {};
    const settings = Object.assign({}, GG.DEFAULTS, imported.settings || {});
    if (!settings.backgroundImage) settings.backgroundImage = current.backgroundImage || '';
    if (!imported.settings?.theme && current.theme) settings.theme = current.theme;
    settings.bookmarkImportFolder = current.bookmarkImportFolder || '';
    settings.sync = current.sync || GG.DEFAULTS.sync;
    for (const key of SETTINGS_META_KEYS) {
      delete settings[key];
      if (key in current) settings[key] = current[key];
    }
    if (opts.localImport) {
      settings.lastLocalChangeAt = Math.max(Date.now(), (current.lastSyncAt || 0) + 1);
    }
    let apps = imported.apps || [];
    let bookmarkIds;
    return navigator.locks.request(RESTORE_LOCK, async () => {
      if (imported.bookmarks && opts.includeBookmarks !== false) {
        const roots = await GG.api.bookmarks.getTree();
        const projected = planRestore(imported.bookmarks, roots, opts.target || settings.bookmarkImportFolder, !!opts.target);
        const target = projected.target;
        const rebuilt = await recreateBookmarks(projected.trees, target);
        if (projected.destinationId) rebuilt.folderIds.set(projected.destinationId, target);
        bookmarkIds = rebuilt.bookmarkIds;
        apps = apps.map(a => ({ ...a, folderId: rebuilt.folderIds.get(a.folderId) || a.folderId }));
        // Finish all additions before any destructive reconciliation.
        if (opts.syncReconcile) await reconcileBookmarks(projected.trees, target);
      }
      if (apps.some(GG.CardBookmarks.isSelection)) {
        apps = GG.CardBookmarks.remapApps(apps, await GG.api.bookmarks.getTree(), bookmarkIds);
      }
      await GG.api.storage.set({ settings, apps, categories: imported.categories || [],
        orderByCat: imported.orderByCat || {}, activeCat: imported.activeCat || null, pinned: imported.pinned || [] });
      return settings;
    });
  }
  function applyConfig(imported, opts) {
    return withSyncLock(() => applyConfigUnlocked(imported, { ...opts, localImport: true }));
  }

  // 兼容旧的 mode 字段（manual/interval/settingsChange/bookmarkChange/startup），
  // 统一转换为 triggers 数组；同时保留手动按钮始终可用。
  function normalizeTriggers(sync) {
    const s = Object.assign({}, GG.DEFAULTS.sync, sync || {});
    let triggers = Array.isArray(s.triggers) ? s.triggers.slice() : [];
    if (triggers.length === 0 && s.mode) {
      if (s.mode === 'manual') triggers = [];
      else triggers = [s.mode];
    }
    triggers = triggers.filter((t) => ['interval', 'settingsChange', 'bookmarkChange', 'cardChange', 'startup'].includes(t));
    s.triggers = triggers;
    if (!['both', 'up', 'down'].includes(s.direction)) s.direction = 'both';
    // 版本化备份已默认开启且不再提供开关，这里强制为 true，
    // 避免旧数据中保存的 false 覆盖默认值（保证所有用户都启用）
    s.versionedBackup = true;
    delete s.mode;
    return s;
  }

  // ---------- WebDAV 通信 ----------
  async function getSyncCfg() {
    const d = await GG.api.storage.get('settings');
    const s = Object.assign({}, GG.DEFAULTS, (d && d.settings) || {});
    return normalizeTriggers(s.sync || GG.DEFAULTS.sync);
  }
  function authHeader(cfg) {
    if (cfg.username) {
      const raw = cfg.username + ':' + (cfg.password || '');
      const b64 = (typeof btoa !== 'undefined'
        ? btoa(raw)
        : Buffer.from(raw).toString('base64'));
      return 'Basic ' + b64;
    }
    return '';
  }

  // ---------- 密码加密（AES-GCM） ----------
  // 用内置口令经 PBKDF2 派生 AES 密钥，加密后存入 storage，避免明文落盘。
  // 说明：密钥随扩展分发，防得住存储明文误读，但无法防御逆向攻击者；
  // 对个人书签扩展而言，这是「加密存储 + 便利」的最佳平衡。
  const ENC_PREFIX = 'enc:';
  const ENC_PASSPHRASE = 'ggbookmark-sync-v1';
  const ENC_SALT = 'ggbookmark-salt-v1';
  async function getCryptoKey() {
    const enc = new TextEncoder();
    const material = await crypto.subtle.importKey('raw', enc.encode(ENC_PASSPHRASE), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: enc.encode(ENC_SALT), iterations: 100000, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }
  async function encryptPassword(plain) {
    if (!plain) return '';
    try {
      const key = await getCryptoKey();
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const enc = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
      const b64 = (arr) => btoa(String.fromCharCode.apply(null, arr));
      return ENC_PREFIX + b64(iv) + ':' + b64(new Uint8Array(enc));
    } catch (e) {
      throw new Error('无法加密 WebDAV 密码，设置未保存');
    }
  }
  async function decryptPassword(stored) {
    if (!stored) return '';
    if (!stored.startsWith(ENC_PREFIX)) return stored; // 兼容旧明文
    try {
      const parts = stored.split(':');
      const ivB64 = parts[1];
      const dataB64 = parts[2];
      const key = await getCryptoKey();
      const iv = Uint8Array.from(atob(ivB64), (c) => c.charCodeAt(0));
      const data = Uint8Array.from(atob(dataB64), (c) => c.charCodeAt(0));
      const dec = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
      return new TextDecoder().decode(dec);
    } catch (e) {
      return ''; // 解密失败（密钥变更等）返回空
    }
  }
  function resolveUrl(cfg) {
    const base = (cfg.server || '').trim().replace(/\/+$/, '');
    if (!base) throw new Error('未配置同步服务器地址');
    if (!/^https?:\/\//i.test(base)) {
      throw new Error('服务器地址需以 http:// 或 https:// 开头');
    }
    return base + '/' + (cfg.filename || 'ggbookmark-config.json').replace(/^\/+/, '');
  }

  async function buildHeaders(cfg, extra) {
    const headers = Object.assign({}, extra || {});
    const plainPwd = await decryptPassword(cfg.password);
    const auth = authHeader({ username: cfg.username, password: plainPwd });
    if (auth) headers['Authorization'] = auth;
    return headers;
  }

  // ---------- 远端探测（HEAD / PROPFIND）----------
  // 返回 { lastModified(ms)|null, contentLength|Number|null, etag } ；文件不存在返回 null
  async function probeRemote(cfg) {
    const url = resolveUrl(cfg);
    const headers = await buildHeaders(cfg);
    let headFallback = null;
    try {
      const res = await fetch(url, { method: 'HEAD', headers, cache: 'no-store' });
      if (res.status === 404) return null;
      if (res.status === 401 || res.status === 403) {
        throw new Error('鉴权失败（' + res.status + '），请检查用户名/密码');
      }
      if (res.ok) {
        const lm = res.headers.get('Last-Modified');
        const cl = res.headers.get('Content-Length');
        const etag = res.headers.get('ETag') || null;
        const lastModified = lm ? (new Date(lm).getTime() || null) : null;
        const meta = {
          lastModified,
          contentLength: cl ? Number(cl) : null,
          etag
        };
        if (etag || lastModified) return meta;
        // HEAD 返回 200 但未暴露 ETag/Last-Modified（如 CORS 限制），继续尝试 PROPFIND
        headFallback = meta;
      }
    } catch (e) {
      if (e && /鉴权/.test(e.message || '')) throw e;
      // HEAD 不支持时降级到 PROPFIND
    }
    // PROPFIND Depth:0 兜底（部分 WebDAV 服务器禁用了 HEAD 或未在 HEAD 暴露验证器）
    try {
      const res = await fetch(url, { method: 'PROPFIND', headers: await buildHeaders(cfg, { Depth: '0' }), cache: 'no-store' });
      if (res.status === 404) return null;
      if (res.status === 401 || res.status === 403) {
        throw new Error('鉴权失败（' + res.status + '），请检查用户名/密码');
      }
      if (!res.ok) {
        if (headFallback) return headFallback;
        throw new Error('服务器返回 ' + res.status);
      }
      const text = await res.text();
      const lmMatch = text.match(/<[^>]*getlastmodified[^>]*>([^<]+)</i);
      const clMatch = text.match(/<[^>]*getcontentlength[^>]*>([^<]+)</i);
      const lm = lmMatch ? new Date(lmMatch[1]).getTime() : null;
      const tag = text.match(/<[^>]*getetag[^>]*>([^<]+)</i)?.[1];
      return {
        lastModified: lm || null,
        contentLength: clMatch ? Number(clMatch[1]) : (headFallback ? headFallback.contentLength : null),
        etag: tag?.trim().replace(/&quot;/g, '"') || null
      };
    } catch (e) {
      if (e && /鉴权/.test(e.message || '')) throw e;
      if (headFallback) return headFallback;
      throw new Error('无法确认远端文件状态：' + e.message);
    }
  }

  async function fetchRemoteText(cfg) {
    const url = resolveUrl(cfg);
    const headers = await buildHeaders(cfg);
    const res = await fetch(url, { method: 'GET', headers, cache: 'no-store' });
    if (res.status === 404) return null;
    if (res.status === 401 || res.status === 403) {
      throw new Error('鉴权失败（' + res.status + '），请检查用户名/密码');
    }
    if (!res.ok) throw new Error('下载失败：' + res.status + ' ' + res.statusText);
    const lm = res.headers.get('Last-Modified');
    const text = await res.text();
    return {
      text,
      lastModified: lm ? (new Date(lm).getTime() || null) : null,
      etag: res.headers.get('ETag') || null
    };
  }

  async function putRemote(url, body, cfg, conditions = {}) {
    const headers = await buildHeaders(cfg, { 'Content-Type': 'application/json', ...conditions });
    const res = await fetch(url, { method: 'PUT', headers, body });
    if (res.status === 412) {
      const err = new Error('上传前远端文件已改变，请重新检查同步状态');
      err.status = 412;
      throw err;
    }
    if (!res.ok) {
      const err = new Error('上传失败：' + res.status + ' ' + res.statusText);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  // ---------- 版本化备份 ----------
  // 版本文件名：在基准文件名后追加时间戳与书签数量，
  // 如 ggbookmark-config.20260823-1158-173104.json（1158 为书签数量）。
  // 书签数量写入文件名，可让「查看版本备份」直接读取名称即可展示，无需下载解析文件。
  function stampOf(date) {
    const d = date || new Date();
    const p = (n, w) => String(n).padStart(w || 2, '0');
    return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }
  function splitFilename(filename) {
    const f = (filename || 'ggbookmark-config.json').replace(/^\/+/, '');
    const dot = f.lastIndexOf('.');
    if (dot > 0) return { base: f.slice(0, dot), ext: f.slice(dot) };
    return { base: f, ext: '' };
  }
  function versionFilename(cfg, date, bookmarkCount) {
    const parts = splitFilename(cfg.filename);
    const count = (bookmarkCount != null && !isNaN(Number(bookmarkCount)))
      ? '-' + Number(bookmarkCount)
      : '';
    return parts.base + '.' + stampOf(date) + count + parts.ext;
  }
  function isVersionFilename(cfg, name) {
    const parts = splitFilename(cfg.filename);
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // 时间戳固定 14 位（YYYYMMDD-HHMMSS），书签数量为可选的纯数字段（可能为空）
    const re = new RegExp('^' + esc(parts.base) + '\\.(\\d{8}-\\d{6})(?:-(\\d+))?' + esc(parts.ext) + '$');
    const m = re.exec(name || '');
    if (!m) return null;
    const s = m[1];
    const time = new Date(
      Number(s.slice(0, 4)), Number(s.slice(4, 6)) - 1, Number(s.slice(6, 8)),
      Number(s.slice(9, 11)), Number(s.slice(11, 13)), Number(s.slice(13, 15))
    ).getTime();
    return {
      stamp: s,
      time: time || 0,
      bookmarkCount: m[2] != null && m[2] !== '' ? Number(m[2]) : null
    };
  }
  // 用 PROPFIND 列出服务器目录下全部版本备份（按时间倒序）
  async function listVersions(cfg) {
    cfg = cfg || await getSyncCfg();
    const base = (cfg.server || '').trim().replace(/\/+$/, '');
    if (!base) return [];
    const headers = await buildHeaders(cfg, { Depth: '1' });
    let res;
    try {
      res = await fetch(base + '/', { method: 'PROPFIND', headers, cache: 'no-store' });
    } catch (e) {
      throw new Error('无法列出服务器目录：' + (e && e.message));
    }
    if (res.status === 401 || res.status === 403) throw new Error('鉴权失败（' + res.status + '）');
    if (!res.ok && res.status !== 207) throw new Error('列目录失败：' + res.status + ' ' + res.statusText);
    const text = await res.text();
    const versions = [];
    // 逐个 <D:response> 解析 href / getlastmodified / getcontentlength
    const blocks = text.split(/<\/?[^>]*response[^>]*>/i).filter((b) => /href/i.test(b));
    for (const b of blocks) {
      const hrefM = b.match(/<[^>]*href[^>]*>([^<]+)</i);
      if (!hrefM) continue;
      let href = '';
      try { href = decodeURIComponent(hrefM[1]); } catch (e) { href = hrefM[1]; }
      const name = href.replace(/\/+$/, '').split('/').pop();
      const v = isVersionFilename(cfg, name);
      if (!v) continue;
      const lmM = b.match(/<[^>]*getlastmodified[^>]*>([^<]+)</i);
      const clM = b.match(/<[^>]*getcontentlength[^>]*>([^<]+)</i);
      versions.push({
        name,
        time: v.time,
        stamp: v.stamp,
        lastModified: lmM ? (new Date(lmM[1]).getTime() || null) : null,
        size: clM ? Number(clM[1]) : null,
        bookmarkCount: v.bookmarkCount,
        folderCount: null
      });
    }
    versions.sort((a, b) => b.time - a.time);
    return versions;
  }
  // 上传版本快照并清理旧版本。
  // 保留策略（versions 已按时间倒序）：当天（最新日期）保留最新 VERSIONS_KEEP_PER_DAY 个；
  // 历史每天只保留该天最后上传的 1 个快照，共保留最近 VERSIONS_KEEP_DAYS 份（不论相隔几天）。
  async function uploadVersionSnapshot(cfg, body, bookmarkCount) {
    const name = versionFilename(cfg, new Date(), bookmarkCount);
    const base = (cfg.server || '').trim().replace(/\/+$/, '');
    const url = base + '/' + name;
    await putRemote(url, body, cfg);
    try {
      const versions = await listVersions(cfg);
      // 按日期（stamp 前 8 位 YYYYMMDD）分组；versions 已按时间倒序，组内也是新→旧
      const byDay = new Map();
      for (const v of versions) {
        const day = v.stamp ? v.stamp.slice(0, 8) : String(v.time || 0);
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day).push(v);
      }
      // 日期按该天最新版本时间倒序（最近日期在前）
      const days = [...byDay.keys()].sort((a, b) => byDay.get(b)[0].time - byDay.get(a)[0].time);
      const keep = new Set();
      days.forEach((day, idx) => {
        const list = byDay.get(day); // 该天内新→旧
        if (idx === 0) {
          // 今天（最新日期）：保留最新 VERSIONS_KEEP_PER_DAY 个
          list.slice(0, VERSIONS_KEEP_PER_DAY).forEach((v) => keep.add(v.name));
        } else if (idx <= VERSIONS_KEEP_DAYS) {
          // 历史每天：只保留该天最后 1 个快照，共保留最近 VERSIONS_KEEP_DAYS 份
          keep.add(list[0].name);
        }
      });
      const extras = versions.filter((v) => !keep.has(v.name));
      for (const v of extras) {
        try {
          await fetch(base + '/' + encodeURIComponent(v.name).replace(/%2F/g, '/'), {
            method: 'DELETE',
            headers: await buildHeaders(cfg)
          });
        } catch (e) { /* 单个删除失败忽略 */ }
      }
      return { name, pruned: extras.length };
    } catch (e) {
      return { name, pruned: 0 }; // 清理失败不影响主流程
    }
  }
  // 下载指定版本文件的内容（不应用）；cfg 可省略（自动读取当前同步配置）
  async function downloadVersion(cfg, name) {
    cfg = cfg || await getSyncCfg();
    const base = (cfg.server || '').trim().replace(/\/+$/, '');
    const url = base + '/' + encodeURIComponent(name).replace(/%2F/g, '/');
    const headers = await buildHeaders(cfg);
    const res = await fetch(url, { method: 'GET', headers, cache: 'no-store' });
    if (!res.ok) throw new Error('下载失败：' + res.status + ' ' + res.statusText);
    const text = await res.text();
    return parseConfig(text);
  }

  // ---------- 同步状态（用于设置页显示与冲突判定） ----------
  async function getSyncState() {
    try {
      const d = await GG.api.storage.get(SYNC_STATE_KEY);
      return (d && d[SYNC_STATE_KEY]) || {};
    } catch (e) {
      return {};
    }
  }
  async function setSyncState(patch) {
    try {
      const cur = await getSyncState();
      const next = Object.assign({}, cur, patch || {});
      await GG.api.storage.set({ [SYNC_STATE_KEY]: next });
      return next;
    } catch (e) {
      return {};
    }
  }

  // 读取 settings 中的同步元数据字段（lastSyncAt / lastRemoteModified / configVersion / lastLocalChangeAt）
  async function getLocalMeta() {
    const d = await GG.api.storage.get('settings');
    const s = (d && d.settings) || {};
    return {
      lastSyncAt: s.lastSyncAt || 0,
      lastLocalChangeAt: s.lastLocalChangeAt || 0,
      lastRemoteModified: s.lastRemoteModified || 0,
      lastRemoteETag: s.lastRemoteETag || '',
      lastRemoteHash: s.lastRemoteHash || '',
      configVersion: s.configVersion || 0,
      lastSyncedFingerprint: s.lastSyncedFingerprint || '',
      settings: s
    };
  }
  async function patchSettingsMeta(patch) {
    const d = await GG.api.storage.get('settings');
    const s = Object.assign({}, (d && d.settings) || {});
    Object.assign(s, patch);
    await GG.api.storage.set({ settings: s });
  }

  // 本地内容是否与上次同步时不同（用于判断“本地是否改过”）。
  // 需同时考虑：书签指纹变化（书签增删改）与设置保存（lastLocalChangeAt 更新）。
  // 任一新于上次同步即视为本地较新。
  async function localHasChanged(meta) {
    if (!meta || !meta.lastSyncAt) return true; // 从未同步过，视为有内容可上传
    // 设置保存会更新 lastLocalChangeAt：若它新于上次同步，说明设置被改过
    if ((meta.lastLocalChangeAt || 0) > (meta.lastSyncAt || 0)) return true;
    const cfg = await getSyncCfg();
    if (cfg.syncBookmarks === false) {
      return false; // 不同步书签且设置未变
    }
    if (!meta.lastSyncedFingerprint) return false;
    const local = await buildConfig({ includeBookmarks: true });
    return local.bookmarkFingerprint !== meta.lastSyncedFingerprint;
  }

  // ---------- 远端配置差异分析（冲突 / 大幅变更提示） ----------
  // Match the identities used by restoration, including the folder path and
  // repeated copies. A moved folder can replace many nodes without changing URLs.
  function countEntries(trees) {
    const counts = new Map();
    function walk(nodes, path) {
      for (const n of nodes) {
        if (n.type === 'folder') walk(n.children, path.concat(n.title));
        else {
          const key = JSON.stringify([path, n.title || n.url, n.url]);
          counts.set(key, (counts.get(key) || 0) + 1);
        }
      }
    }
    for (const sub of trees) walk(sub.node.children, []);
    return counts;
  }
  async function diffRemote(remoteCfg, localCfg) {
    const localTrees = localCfg.bookmarks;
    const roots = [{children: localTrees.map(s => s.node)}];
    const requested = (await GG.api.storage.get('settings')).settings?.bookmarkImportFolder;
    const projected = planRestore(remoteCfg.bookmarks, roots, requested);
    const local = countEntries([{node: projected.localTarget}]);
    const remote = countEntries(projected.trees);
    let added = 0, removed = 0, localCount = 0, remoteCount = 0;
    for (const [key, n] of local) {
      localCount += n;
      removed += Math.max(0, n - (remote.get(key) || 0));
    }
    for (const [key, n] of remote) {
      remoteCount += n;
      added += Math.max(0, n - (local.get(key) || 0));
    }
    const ratio = (added + removed) / Math.max(1, localCount);
    return { added, removed, localCount, remoteCount, ratio, big: ratio > CONFLICT_THRESHOLD };
  }

  // ---------- 状态判定：本地较新 / 远端较新 / 已同步 / 冲突 / 无远端 ----------
  // 归一化 ETag 的表示差异（强/弱 ETag 前缀、成对引号），避免同一内容因 PUT/HEAD/GET
  // 返回的 ETag 表示形式不同而被误判为「远端已变化」，导致假冲突。
  function normalizeETag(tag) {
    if (!tag) return '';
    let t = String(tag).trim();
    if (t.startsWith('W/') || t.startsWith('w/')) t = t.slice(2);
    if (t.length >= 2 && t[0] === '"' && t[t.length - 1] === '"') t = t.slice(1, -1);
    return t;
  }
  // 返回值: { status, remoteMeta, localMeta }
  // status: 'no-remote' | 'in-sync' | 'local-newer' | 'remote-newer' | 'conflict'
  async function assessState(cfg) {
    cfg = cfg || await getSyncCfg();
    const meta = await getLocalMeta();
    const remote = await probeRemote(cfg);
    if (!remote) {
      return { status: 'no-remote', remoteMeta: null, localMeta: meta };
    }
    const remoteTs = remote.lastModified || 0;
    const syncedTs = meta.lastRemoteModified || 0;
    // ETag 相同说明远端内容与上次同步时完全一致：即使服务器刷新了 Last-Modified
    // （或 HEAD/GET 时间戳不一致），也不应视为远端有变化。
    // 但 ETag 不同不能只看 Last-Modified：HTTP 时间是秒级精度，同一秒内两次上传
    // 的 Last-Modified 可能完全相同，仅靠时间戳会漏掉真正的远端变更。
    const hasEtagPair = !!(meta.lastRemoteETag && remote.etag);
    const remoteChanged = hasEtagPair
      ? normalizeETag(meta.lastRemoteETag) !== normalizeETag(remote.etag)
      : (!syncedTs || !remoteTs || remoteTs !== syncedTs);
    // 从未同步过（本机首次接入，无本地同步点）且远端已有配置：
    // 本地没有可依据的基线，直接视为远端较新，应下载远端配置，
    // 而不是把“从未同步”误判为本地有改动而进入冲突。
    if (!meta.lastSyncAt && remote) {
      return { status: 'remote-newer', remoteMeta: remote, localMeta: meta };
    }
    const localChanged = await localHasChanged(meta);

    if (!remoteChanged && !localChanged) {
      return { status: 'in-sync', remoteMeta: remote, localMeta: meta };
    }
    if (remoteChanged && localChanged) {
      return { status: 'conflict', remoteMeta: remote, localMeta: meta };
    }
    if (remoteChanged) {
      return { status: 'remote-newer', remoteMeta: remote, localMeta: meta };
    }
    return { status: 'local-newer', remoteMeta: remote, localMeta: meta };
  }

  function formatStrongETag(tag) {
    if (!tag) return null;
    const t = String(tag).trim();
    if (!t || /^w\//i.test(t)) return null;
    return (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ? t : '"' + t + '"';
  }
  function sameRemoteVersion(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    if (a.etag || b.etag) {
      return !!(a.etag && b.etag && normalizeETag(a.etag) === normalizeETag(b.etag));
    }
    if (a.lastModified && b.lastModified) {
      if (a.lastModified !== b.lastModified) return false;
      if (a.contentLength != null && b.contentLength != null && a.contentLength !== b.contentLength) return false;
      return true;
    }
    return false;
  }

  // ---------- 上传 / 下载（含元数据维护与版本化备份） ----------
  async function doUpload(cfg, remoteMeta, force = false, expectedHash = '') {
    cfg = cfg || await getSyncCfg();
    if (!cfg.server) throw new Error('未配置同步');
    const includeBookmarks = cfg.syncBookmarks !== false;
    const started = Date.now();
    const data = await buildConfig({ includeBookmarks });
    const unconditionalForce = force && includeBookmarks;
    if (!unconditionalForce && remoteMeta === undefined) remoteMeta = await probeRemote(cfg);
    let writeVersion = remoteMeta;
    if (!includeBookmarks && remoteMeta) {
      // Settings-only writers share the main file with full-bookmark devices.
      const file = await readRemoteConfig(cfg);
      if (remoteMeta.etag && file.etag && normalizeETag(remoteMeta.etag) !== normalizeETag(file.etag)) {
        throw new Error('读取期间远端文件已改变，请重新同步');
      }
      const saved = file.config;
      data.bookmarks = saved.bookmarks || null;
      Object.assign(data, countBookmarksInConfig(data));
      data.bookmarkFingerprint = data.bookmarks ? fingerprintConfig(data) : '';
      data.configVersion = saved.configVersion || 0;
      // A server can expose validators only on HEAD/PROPFIND.
      writeVersion = {
        etag: file.etag || remoteMeta.etag,
        lastModified: file.lastModified || remoteMeta.lastModified,
        contentLength: remoteMeta.contentLength ?? null
      };
    }
    const conditions = {};
    if (!unconditionalForce) {
      const strongEtag = writeVersion ? formatStrongETag(writeVersion.etag) : null;
      if (!writeVersion) conditions['If-None-Match'] = '*';
      else if (strongEtag) conditions['If-Match'] = strongEtag;
      else if (writeVersion.lastModified) conditions['If-Unmodified-Since'] = new Date(writeVersion.lastModified).toUTCString();
      else if (!force || !includeBookmarks) throw new Error('服务器未提供 ETag 或修改时间，无法安全覆盖已有备份');
    }
    const body = JSON.stringify(data, null, 2);
    const url = resolveUrl(cfg);
    let putRes;
    try {
      putRes = await putRemote(url, body, cfg, conditions);
    } catch (err) {
      if (err && err.status === 412 && Object.keys(conditions).length > 0) {
        // 部分 WebDAV 服务（如坚果云、Alist 或带代理的服务）不兼容条件 PUT 头
        // （If-Match / If-Unmodified-Since / If-None-Match），会误返回 412。
        // 重新探测远端：若版本确已改变则报错拦截；若版本未变则降级为无条件 PUT。
        let latest;
        try {
          latest = await probeRemote(cfg);
        } catch (probeErr) {
          throw err;
        }
        if (!sameRemoteVersion(writeVersion, latest)) {
          // 若服务端 ETag 每次漂移，但已知远端内容哈希，则再核对一次实际内容是否未变化
          let contentUnchanged = false;
          if (expectedHash) {
            try {
              const file = await fetchRemoteText(cfg);
              if (file && await sha256Hex(file.text) === expectedHash) {
                contentUnchanged = true;
              }
            } catch (e) { /* 无法确认则按并发修改拒绝 */ }
          }
          if (!contentUnchanged) throw err;
        }
        putRes = await putRemote(url, body, cfg, {});
      } else {
        throw err;
      }
    }
    // PUT 响应头通常带有服务器侧 Last-Modified / ETag。若缺失，通过 probeRemote 补全
    // 与 assessState 同源的基线，避免 PUT/GET/HEAD 响应头差异导致的假冲突。
    const putLastModified = putRes.headers.get('Last-Modified');
    let putETag = putRes.headers.get('ETag');
    let putTs = Date.parse(putLastModified) || 0;
    if (!putETag || !putTs) {
      try {
        const probe = await probeRemote(cfg);
        if (probe) {
          if (!putETag) {
            const file = await fetchRemoteText(cfg);
            if (file?.text === body) {
              putETag = probe.etag || file.etag || '';
              putTs = probe.lastModified || file.lastModified || putTs;
            }
          } else {
            putETag = probe.etag || putETag;
            putTs = probe.lastModified || putTs;
          }
        }
      } catch (error) { /* The PUT succeeded. Leave unknown validators unset. */ }
    }
    const bodyHash = await sha256Hex(body);
    // 版本化备份：当天保留最新 3 个，历史每天保留最后 1 个、共保留最近 5 份（不论相隔几天）
    let versionInfo = null;
    if (cfg.versionedBackup) {
      try { versionInfo = await uploadVersionSnapshot(cfg, body, data.bookmarkCount); } catch (e) { /* 版本备份失败不阻塞主上传 */ }
    }
    const now = Date.now();
    await patchSettingsMeta({
      lastSyncAt: started,
      lastSyncedFingerprint: includeBookmarks ? data.bookmarkFingerprint : '',
      lastRemoteModified: putTs || 0,
      lastRemoteETag: putETag || '',
      lastRemoteHash: bodyHash,
      // Preserve any local edit made while the upload was in flight.
      configVersion: data.configVersion || 0
    });
    await setSyncState({
      lastSuccessAt: now,
      lastDirection: 'upload',
      lastError: '',
      conflict: null
    });
    return { versionInfo, bookmarkCount: data.bookmarkCount };
  }

  async function sha256Hex(text) {
    if (typeof crypto === 'undefined' || !crypto.subtle || typeof TextEncoder === 'undefined') return '';
    const bytes = new TextEncoder().encode(text || '');
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
  }

  async function readRemoteConfig(cfg) {
    const file = await fetchRemoteText(cfg);
    if (!file) throw new Error('远端没有配置文件（404）');
    const config = parseConfig(file.text);
    const contentHash = await sha256Hex(file.text);
    const revision = file.etag || contentHash;
    return { ...file, config, revision, contentHash };
  }

  async function inspectDownload(cfg, file) {
    const includeBookmarks = cfg.syncBookmarks !== false && !!file.config.bookmarks;
    const local = includeBookmarks ? await buildConfig({ includeBookmarks: true }) : null;
    const diff = local ? await diffRemote(file.config, local) : null;
    const info = { revision: file.revision, remoteLastModified: file.lastModified || 0,
      remoteBookmarkCount: countBookmarksInConfig(file.config).bookmarkCount,
      localBookmarkCount: local?.bookmarkCount ?? null, diff };
    return { local, info, includeBookmarks };
  }

  async function pending(type, info) {
    const conflict = { ...info, type, time: Date.now() };
    await setSyncState({ lastCheckAt: Date.now(), conflict });
    return { action: type, info: conflict };
  }

  async function doDownload(cfg, file, confirmed, remoteMeta) {
    const meta = await getLocalMeta();
    const { local, info, includeBookmarks } = await inspectDownload(cfg, file);
    const firstEmpty = !meta.lastSyncAt && info.diff?.localCount === 0;
    if (!confirmed && info.diff?.big && !firstEmpty) return pending('big-change', info);
    const syncReconcile = !!(local && meta.lastSyncAt && meta.lastSyncedFingerprint === local.bookmarkFingerprint);
    const applied = await applyConfigUnlocked(file.config, { includeBookmarks, syncReconcile });
    // 优先使用与 assessState 同源的 probeRemote 元数据作为同步基线，
    // 避免 GET 与 HEAD/PROPFIND 返回的 ETag/Last-Modified 不一致引发单设备假冲突。
    let probe = remoteMeta;
    if (!probe) {
      try { probe = await probeRemote(cfg); } catch (e) { probe = null; }
    }
    const baseETag = (probe && probe.etag) || file.etag || '';
    const baseModified = (probe && probe.lastModified) || file.lastModified || 0;
    const now = Date.now();
    await patchSettingsMeta({
      lastSyncAt: now, lastLocalChangeAt: now,
      lastSyncedFingerprint: includeBookmarks ? fingerprintConfig(file.config) : '',
      lastRemoteModified: baseModified,
      lastRemoteETag: baseETag,
      lastRemoteHash: file.contentHash || '',
      configVersion: file.config.configVersion || 0
    });
    await setSyncState({ lastSuccessAt: now, lastDirection: 'download', lastError: '', conflict: null });
    return { action: 'downloaded', applied };
  }

  async function healUnchangedRemoteBaseline(state, file) {
    const baseETag = (state.remoteMeta && state.remoteMeta.etag) || file.etag || '';
    const baseModified = (state.remoteMeta && state.remoteMeta.lastModified) || file.lastModified || 0;
    await patchSettingsMeta({
      lastRemoteETag: baseETag,
      lastRemoteModified: baseModified,
      lastRemoteHash: file.contentHash || state.localMeta.lastRemoteHash || ''
    });
  }

  async function syncOnce(opts) {
    const cfg = await getSyncCfg();
    if (!cfg.server) throw new Error('未配置同步服务器地址');
    if (opts.resolve) {
      const file = await readRemoteConfig(cfg);
      const expected = opts.revision || (await getSyncState()).conflict?.revision;
      if (!expected || expected !== file.revision) throw new Error('远端状态已改变，请重新检查后确认');
      if (opts.resolve === 'remote') return doDownload(cfg, file, true);
      if (opts.resolve !== 'local') throw new Error('未知的冲突处理方式');
      return { action: 'uploaded', ...await doUpload(cfg, file) };
    }
    const direction = opts.direction || cfg.direction;
    if (direction === 'up') return { action: 'uploaded', ...await doUpload(cfg) };
    if (direction === 'down') return doDownload(cfg, await readRemoteConfig(cfg), false);
    const state = await assessState(cfg);
    if (state.status === 'no-remote' || state.status === 'local-newer') {
      return { action: 'uploaded', firstTime: !state.remoteMeta, ...await doUpload(cfg, state.remoteMeta) };
    }
    if (state.status === 'in-sync') {
      await setSyncState({ lastCheckAt: Date.now(), lastError: '', conflict: null });
      return { action: 'in-sync' };
    }
    const file = await readRemoteConfig(cfg);
    // 若远端内容哈希与上次同步完全一致，说明仅是服务端 ETag/Last-Modified 漂移，并非真正远端修改
    if (state.localMeta.lastSyncAt && state.localMeta.lastRemoteHash && file.contentHash === state.localMeta.lastRemoteHash) {
      await healUnchangedRemoteBaseline(state, file);
      if (state.status === 'conflict') {
        return { action: 'uploaded', ...await doUpload(cfg, state.remoteMeta, false, file.contentHash) };
      }
      await setSyncState({ lastCheckAt: Date.now(), lastError: '', conflict: null });
      return { action: 'in-sync' };
    }
    if (state.status === 'conflict') {
      const { info } = await inspectDownload(cfg, file);
      return pending('conflict', info);
    }
    return doDownload(cfg, file, false, state.remoteMeta);
  }

  function smartSync(opts = {}) {
    return withSyncLock(() => syncOnce(opts));
  }
  function resolveConflict(resolve, revision) {
    return smartSync({ resolve, revision });
  }
  function upload() {
    return withSyncLock(() => doUpload(undefined, undefined, true));
  }
  async function download() {
    const result = await smartSync({ direction: 'down' });
    if (result.action !== 'downloaded') throw new Error('远端变更超过 20%，请先确认下载');
    return result.applied;
  }
  async function checkStatus() {
    const cfg = await getSyncCfg();
    if (!cfg.server) return { status: 'no-server' };
    const state = await assessState(cfg);
    let { status } = state;
    const { remoteMeta, localMeta } = state;
    const out = { status, remoteMeta, localMeta: { lastSyncAt: localMeta.lastSyncAt,
      lastLocalChangeAt: localMeta.lastLocalChangeAt, lastRemoteModified: localMeta.lastRemoteModified,
      configVersion: localMeta.configVersion } };
    if (status === 'conflict' || status === 'remote-newer') {
      const file = await readRemoteConfig(cfg);
      if (localMeta.lastSyncAt && localMeta.lastRemoteHash && file.contentHash === localMeta.lastRemoteHash) {
        await healUnchangedRemoteBaseline(state, file);
        out.status = status === 'conflict' ? 'local-newer' : 'in-sync';
      } else {
        out.info = (await inspectDownload(cfg, file)).info;
      }
    }
    return out;
  }

  // ---------- 定时任务 ----------
  async function scheduleAlarm() {
    await GG.api.alarms.clear(SYNC_ALARM);
    const cfg = await getSyncCfg();
    const triggers = Array.isArray(cfg.triggers) ? cfg.triggers : [];
    if (cfg.enabled && triggers.includes('interval') && Number(cfg.intervalMinutes) > 0) {
      await GG.api.alarms.create(SYNC_ALARM, { periodInMinutes: Number(cfg.intervalMinutes) });
    }
  }

  // 自动同步（后台统一入口）：执行智能同步并记录日志，必要时通过消息提示用户
  async function autoSync(source) {
    const cfg = await getSyncCfg();
    const base = { source: source || '自动同步', target: 'webdav', filename: cfg.filename || 'ggbookmark-config.json' };
    try {
      const r = await smartSync({ source });
      if (r.action === 'uploaded') {
        const m = (source || '自动同步') + '：已上传到服务器';
        await log(Object.assign({}, base, { type: 'upload', ok: true, msg: m }));
        GG.api.runtime.sendMessage({ type: 'gg-sync-log', ok: true, msg: m }).catch(() => {});
      } else if (r.action === 'downloaded') {
        const m = (source || '自动同步') + '：远端较新，已下载并应用';
        await log(Object.assign({}, base, { type: 'download', ok: true, msg: m }));
        GG.api.runtime.sendMessage({ type: 'gg-sync-log', ok: true, msg: m }).catch(() => {});
        GG.api.runtime.sendMessage({ type: 'gg-config-imported' }).catch(() => {});
      } else if (r.action === 'in-sync') {
        await log(Object.assign({}, base, { type: 'other', ok: true, msg: (source || '自动同步') + '：本地与远端已是最新' }));
      } else if (r.action === 'conflict' || r.action === 'big-change') {
        const m = (source || '自动同步') + '：检测到' + (r.action === 'conflict' ? '本地与远端均有修改（冲突）' : '远端变更较大（超过 20%）') + '，请到设置页选择处理方式';
        await log(Object.assign({}, base, { type: 'other', ok: false, msg: m }));
        GG.api.runtime.sendMessage({ type: 'gg-sync-log', ok: false, msg: m }).catch(() => {});
      }
      return r;
    } catch (e) {
      const m = (source || '自动同步') + '失败：' + (e && e.message);
      await log(Object.assign({}, base, { type: 'upload', ok: false, msg: m }));
      await setSyncState({ lastError: m, lastCheckAt: Date.now() }).catch(() => {});
      GG.api.runtime.sendMessage({ type: 'gg-sync-log', ok: false, msg: m }).catch(() => {});
      throw e;
    }
  }

  async function handleAlarm(alarm) {
    if (!alarm || alarm.name !== SYNC_ALARM) return;
    const cfg = await getSyncCfg();
    const triggers = Array.isArray(cfg.triggers) ? cfg.triggers : [];
    if (!cfg.enabled || !triggers.includes('interval')) {
      const m = '定时同步被跳过：未启用或定时触发未勾选';
      await log({ type: 'other', source: '定时同步', target: 'webdav', filename: cfg.filename || 'ggbookmark-config.json', ok: false, msg: m });
      GG.api.runtime.sendMessage({ type: 'gg-sync-log', ok: false, msg: m }).catch(() => {});
      return;
    }
    await autoSync('定时同步').catch(() => {});
  }

  // ---------- 书签变更触发同步（后台） ----------
  // 在 service worker 中监听书签增删改，触发「书签被修改时」同步，
  // 这样无需打开 newtab 页也能生效。用防抖合并批量操作。
  let bookmarkSyncTimer = null;
  async function handleBookmarkChange() {
    try {
      // 恢复书签期间由 applyConfig 触发的批量 onCreated，不应被当作“用户改了书签”。
      // 此时跳过 lastLocalChangeAt 写回与触发同步，避免与正在写入的外观设置竞争覆盖。
      if (await isRestoring()) return;
      const cfg = await getSyncCfg();
      if (cfg.syncBookmarks === false) return;
      // 记录本地变更时间点，供冲突判定使用；确保严格大于上次同步点，避免同毫秒误判
      const meta = await getLocalMeta();
      await patchSettingsMeta({ lastLocalChangeAt: Math.max(Date.now(), (meta.lastSyncAt || 0) + 1) });
      const triggers = Array.isArray(cfg.triggers) ? cfg.triggers : [];
      if (!cfg.enabled || !triggers.includes('bookmarkChange')) return;
      if (bookmarkSyncTimer) clearTimeout(bookmarkSyncTimer);
      bookmarkSyncTimer = setTimeout(async () => {
        bookmarkSyncTimer = null;
        await autoSync('书签变更').catch(() => {});
      }, 30000); // 书签变更后延迟 再同步，避免频繁操作刷屏
    } catch (e) { /* 忽略配置读取错误 */ }
  }

  // ---------- 设置变更触发同步（后台） ----------
  // 设置变更由后台统一监听触发：页面（newtab）的 storage.onChanged 在多个标签页中
  // 每个都会触发各自的防抖同步（节流是各上下文独立的），会造成多标签页重复上传；
  // 而后台是唯一的入口，天然合并所有标签页的设置变更，且不依赖页面是否打开。
  // 同步引擎自己写入的元数据字段不视为用户设置变更。
  const SETTINGS_META_KEYS = ['lastSyncAt', 'lastLocalChangeAt', 'lastRemoteModified', 'lastRemoteETag', 'lastRemoteHash', 'lastSyncedFingerprint', 'configVersion'];
  function settingsSubstantiallyChanged(prev, next) {
    prev = Object.assign({}, GG.DEFAULTS, prev || {});
    next = Object.assign({}, GG.DEFAULTS, next || {});
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
    for (const k of keys) {
      if (SETTINGS_META_KEYS.includes(k)) continue;
      const a = prev[k];
      const b = next[k];
      if (k === 'sync') {
        if (JSON.stringify(a || {}) !== JSON.stringify(b || {})) return true;
        continue;
      }
      const sa = (typeof a === 'object' && a !== null) ? JSON.stringify(a) : String(a);
      const sb = (typeof b === 'object' && b !== null) ? JSON.stringify(b) : String(b);
      if (sa !== sb) return true;
    }
    return false;
  }

  let settingsSyncTimer = null;
  async function handleSettingsChange(changes, area) {
    if (area !== 'local' || !changes || !changes.settings) return;
    try {
      if (await isRestoring()) return;
      const prev = changes.settings.oldValue || {};
      const next = changes.settings.newValue || {};
      if (!settingsSubstantiallyChanged(prev, next)) return;
      const cfg = await getSyncCfg();
      const triggers = Array.isArray(cfg.triggers) ? cfg.triggers : [];
      if (!cfg.enabled || !triggers.includes('settingsChange')) return;
      if (settingsSyncTimer) clearTimeout(settingsSyncTimer);
      settingsSyncTimer = setTimeout(async () => {
        settingsSyncTimer = null;
        await autoSync('设置更改').catch(() => {});
      }, 30000); // 与页面防抖一致，合并连续保存
    } catch (e) { /* 忽略配置读取错误 */ }
  }

  // ---------- 卡片变更触发同步（后台） ----------
  // 卡片数据存于独立 storage 键（apps / categories / orderByCat / activeCat / pinned），
  // 由后台统一监听触发「卡片更改」同步：页面（newtab）在多个标签页中每个都会各自触发
  // 防抖同步（节流上下文独立），会造成多标签页重复上传；后台是唯一入口，天然合并。
  const CARD_CHANGE_KEYS = ['apps', 'categories', 'orderByCat', 'activeCat', 'pinned'];
  let cardSyncTimer = null;
  async function handleCardChange(changes, area) {
    if (area !== 'local' || !changes) return;
    if (!CARD_CHANGE_KEYS.some((k) => k in changes)) return;
    try {
      if (await isRestoring()) return;
      // 记录本地变更时间点，供冲突判定使用；确保严格大于上次同步点，避免同毫秒误判
      const meta = await getLocalMeta();
      await patchSettingsMeta({ lastLocalChangeAt: Math.max(Date.now(), (meta.lastSyncAt || 0) + 1) });
      const cfg = await getSyncCfg();
      const triggers = Array.isArray(cfg.triggers) ? cfg.triggers : [];
      if (!cfg.enabled || !triggers.includes('cardChange')) return;
      if (cardSyncTimer) clearTimeout(cardSyncTimer);
      cardSyncTimer = setTimeout(async () => {
        cardSyncTimer = null;
        await autoSync('卡片更改').catch(() => {});
      }, 30000); // 防抖合并连续操作（拖动卡片、连点保存）
    } catch (e) { /* 忽略配置读取错误 */ }
  }

  // ---------- 浏览器启动触发同步（后台） ----------
  async function handleStartup() {
    try {
      const cfg = await getSyncCfg();
      const triggers = Array.isArray(cfg.triggers) ? cfg.triggers : [];
      if (!cfg.enabled || !triggers.includes('startup')) return;
      await autoSync('浏览器启动').catch(() => {});
    } catch (e) { /* 忽略配置读取错误 */ }
  }

  // 仅在后台 service worker 上下文注册定时 alarm 监听，避免页面与后台双份触发
  // 造成重复同步。页面上下文（typeof window !== 'undefined'）不注册。
  const isBackground = (typeof window === 'undefined');
  if (isBackground && GG.api.alarms && GG.api.alarms.onAlarm) {
    GG.api.alarms.onAlarm.addListener(handleAlarm);
    // 后台启动/安装时重新登记定时同步，避免依赖标签页打开才调度
    if (GG.api.runtime.onStartup) {
      GG.api.runtime.onStartup.addListener(() => { scheduleAlarm().catch(() => {}); handleStartup().catch(() => {}); });
    }
    if (GG.api.runtime.onInstalled) {
      GG.api.runtime.onInstalled.addListener(() => { scheduleAlarm().catch(() => {}); });
    }
    // 后台监听书签变更，触发「书签被修改时」同步（不依赖页面打开）
    GG.api.bookmarks.onCreated.addListener(handleBookmarkChange);
    GG.api.bookmarks.onRemoved.addListener(handleBookmarkChange);
    GG.api.bookmarks.onMoved.addListener(handleBookmarkChange);
    GG.api.bookmarks.onChanged.addListener(handleBookmarkChange);
    if (GG.api.storage.onChanged) {
      GG.api.storage.onChanged.addListener(handleSettingsChange);
      GG.api.storage.onChanged.addListener(handleCardChange);
    }
  }

  // 测试连接：使用传入的同步配置（可由界面实时读取，无需先保存）
  async function testConnection(cfg) {
    const sync = Object.assign({}, GG.DEFAULTS.sync, cfg || {});
    const url = resolveUrl(sync);
    const headers = {};
    const auth = authHeader(sync);
    if (auth) headers['Authorization'] = auth;
    // 依次尝试 GET -> HEAD -> PROPFIND，只要有一次成功（含 404）即视为可达
    const attempts = [
      { method: 'GET' },
      { method: 'HEAD' },
      { method: 'PROPFIND', h: { Depth: '0' } }
    ];
    let lastErr = null;
    for (const a of attempts) {
      try {
        const res = await fetch(url, {
          method: a.method,
          headers: Object.assign({}, headers, a.h || {})
        });
        if (res.status === 401 || res.status === 403) {
          throw new Error('鉴权失败（' + res.status + '），请检查用户名/密码');
        }
        if (res.status >= 200 && res.status < 500) return res.status;
        lastErr = new Error('服务器返回：' + res.status + ' ' + res.statusText);
      } catch (e) {
        lastErr = e;
      }
    }
    if (lastErr) {
      if (/NetworkError|Failed to fetch|TypeError/i.test(lastErr.message || '')) {
        throw new Error('无法连接（' + url + '）。请确认地址可访问、协议为 http(s)，且扩展已获网络权限。');
      }
      throw lastErr;
    }
    throw new Error('连接失败');
  }

  // ---------- 同步日志 ----------
  const SYNC_LOG_KEY = 'syncLogs';
  const MAX_LOGS = 100;
  // 写入一条同步日志。
  // opts: { type: 'upload'|'download'|'test'|'other', source: 触发源, target: 'webdav'|'本地',
  //          filename: 文件名, ok: 是否成功, msg: 附加信息(如错误) }
  async function log(opts) {
    opts = opts || {};
    try {
      const data = await GG.api.storage.get(SYNC_LOG_KEY);
      const logs = Array.isArray(data && data[SYNC_LOG_KEY]) ? data[SYNC_LOG_KEY] : [];
      logs.push({
        time: Date.now(),
        type: opts.type || 'other',
        source: opts.source || '手动',
        target: opts.target || 'webdav',
        filename: opts.filename || '',
        ok: !!opts.ok,
        msg: opts.msg || ''
      });
      // 只保留最近 MAX_LOGS 条
      const trimmed = logs.slice(-MAX_LOGS);
      await GG.api.storage.set({ [SYNC_LOG_KEY]: trimmed });
      return trimmed;
    } catch (e) {
      return [];
    }
  }
  // 读取同步日志（最新的在前）
  async function getLogs() {
    try {
      const data = await GG.api.storage.get(SYNC_LOG_KEY);
      const logs = Array.isArray(data && data[SYNC_LOG_KEY]) ? data[SYNC_LOG_KEY] : [];
      return logs.slice().reverse();
    } catch (e) {
      return [];
    }
  }
  // 清空同步日志
  async function clearLogs() {
    try { await GG.api.storage.remove(SYNC_LOG_KEY); } catch (e) {}
  }

  GG.Sync = {
    buildConfig,
    parseConfig,
    applyConfig,
    upload,
    download,
    smartSync,
    resolveConflict,
    checkStatus,
    probeRemote,
    assessState,
    getSyncState,
    setSyncState,
    listVersions,
    downloadVersion,
    countBookmarksInConfig,
    fingerprintConfig,
    testConnection,
    scheduleAlarm,
    getSyncCfg,
    normalizeTriggers,
    log,
    getLogs,
    clearLogs,
    encryptPassword,
    decryptPassword,
    SYNC_ALARM,
    SYNC_STATE_KEY,
    CONFLICT_THRESHOLD
  };
})();
