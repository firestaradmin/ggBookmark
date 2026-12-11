const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function folder(id, title, children = []) {
  return { id, title, type: 'folder', children };
}

function tree(count) {
  const leaves = Array.from({ length: count }, (_, i) => ({
    id: String(i + 100), parentId: '1', title: 'Page ' + i,
    type: 'bookmark', url: 'https://example.invalid/' + i
  }));
  return [folder('0', '', [folder('1', 'Bookmarks bar', leaves)])];
}

function fixture({ local = 10, remote = 2, options = {}, probeStatus = 200, initialTag = '"v2"', rejectConditionalPut = false, omitGetValidators = false, driftHeadTag = false } = {}) {
  const roots = tree(local);
  const bar = roots[0].children[0];
  const stored = { settings: { sync: { server: 'https://dav.invalid', filename: 'main.json', ...options } }, apps: [] };
  const requests = [];
  let remoteConfig = { version: '1.8.2', settings: {}, apps: [], bookmarks: [{ node: tree(remote)[0].children[0] }] };
  let tag = initialTag, changeAtPut = false, activeWrites = 0, peakWrites = 0, headCount = 0;
  let sequence = 0, childReads = 0;
  function find(id, nodes = roots) {
    for (const node of nodes) {
      if (node.id === id) return node;
      const child = node.children && find(id, node.children);
      if (child) return child;
    }
  }
  const bookmarks = {
    getTree: async () => structuredClone(roots),
    getChildren: async id => { childReads++; return structuredClone(find(id).children); },
    create: async data => {
      const node = { ...data, id: 'new-' + (++sequence), type: data.url ? 'bookmark' : 'folder' };
      if (!data.url) node.children = [];
      find(data.parentId).children.push(node);
      return structuredClone(node);
    },
    remove: async id => {
      const parent = find(find(id).parentId);
      parent.children = parent.children.filter(n => n.id !== id);
    }
  };
  bookmarks.removeTree = bookmarks.remove;
  const storage = {
    get: async () => structuredClone(stored),
    set: async values => Object.assign(stored, structuredClone(values))
  };
  const response = (status, data, customTag = tag) => new Response(data, { status, headers: customTag ? { ETag: customTag } : {} });
  async function fetch(url, { method, headers, body }) {
    requests.push({ method, url, headers });
    if (method === 'GET') return response(200, JSON.stringify(remoteConfig), omitGetValidators ? '' : tag);
    if (method === 'HEAD') return response(probeStatus, undefined, driftHeadTag ? `"drift-${++headCount}"` : tag);
    if (method === 'PROPFIND') return response(probeStatus, '');
    if (method !== 'PUT') throw Error(method);
    if (url.endsWith('/main.json')) {
      if (rejectConditionalPut && (headers['If-Match'] || headers['If-Unmodified-Since'] || headers['If-None-Match'])) {
        return response(412);
      }
      if (changeAtPut) tag = '"changed"';
      if (headers['If-Match'] && headers['If-Match'] !== tag) return response(412);
      activeWrites++;
      peakWrites = Math.max(peakWrites, activeWrites);
      await new Promise(resolve => setImmediate(resolve));
      activeWrites--;
      remoteConfig = JSON.parse(body);
      tag = '"written"';
    }
    return response(200);
  }
  const locks = new Map();
  const navigator = { locks: { request(name, action) {
    const run = (locks.get(name) || Promise.resolve()).then(action);
    locks.set(name, run.catch(() => {}));
    return run;
  } } };
  function instance() {
    const GG = { api: { bookmarks, storage } };
    const context = vm.createContext({ window: { GG }, navigator, fetch, console, TextEncoder, crypto });
    for (const name of ['store', 'card-bookmarks', 'sync']) {
      vm.runInContext(fs.readFileSync(path.join(__dirname, '../lib', name + '.js'), 'utf8'), context);
    }
    return GG.Sync;
  }
  const sync = instance();
  async function baseline() {
    Object.assign(stored.settings, { lastSyncAt: 1, lastLocalChangeAt: 1, lastRemoteETag: '"v1"',
      lastSyncedFingerprint: (await sync.buildConfig()).bookmarkFingerprint });
  }
  return { sync, instance, baseline, stored, bar, bookmarks, requests, childReads: () => childReads,
    remote: () => remoteConfig, setRemote: data => { remoteConfig = data; tag += 'x'; },
    race: () => { changeAtPut = true; }, peakWrites: () => peakWrites };
}

test('a deletion-only remote change needs confirmation, including download-only mode', async () => {
  for (const direction of ['both', 'down']) {
    const f = fixture({ options: { direction } });
    await f.baseline();
    const r = await f.sync.smartSync();
    assert.equal(r.action, 'big-change');
    assert.equal(r.info.diff.removed, 8);
    assert.equal(f.bar.children.length, 10);
    assert.equal((await f.sync.smartSync()).action, 'big-change');
    assert.equal(f.stored.syncState.conflict.type, 'big-change');
    assert.equal((await f.sync.resolveConflict('remote')).action, 'downloaded');
    assert.equal(f.bar.children.length, 2);
  }
});

test('keeping local after a large remote change actually uploads the local data', async () => {
  const f = fixture({ local: 5, remote: 15 });
  await f.baseline();
  assert.equal((await f.sync.smartSync()).action, 'big-change');
  assert.equal((await f.sync.resolveConflict('local')).action, 'uploaded');
  assert.equal(f.remote().bookmarkCount, 5);
});

test('a failed probe or local snapshot cannot overwrite an existing backup', async () => {
  for (const fault of ['probe', 'snapshot']) {
    const f = fixture({ probeStatus: fault === 'probe' ? 503 : 200, options: { direction: fault === 'snapshot' ? 'up' : 'both' } });
    if (fault === 'snapshot') f.bookmarks.getTree = async () => { throw Error('snapshot unavailable'); };
    await assert.rejects(f.sync.smartSync());
    assert.ok(!f.requests.some(r => r.method === 'PUT'));
  }
});

test('settings-only sync preserves native bookmarks and the remote bookmark payload', async () => {
  const f = fixture({ local: 0, remote: 3, options: { syncBookmarks: false } });
  await f.sync.smartSync();
  assert.equal(f.bar.children.length, 0);
  const before = f.remote().bookmarks;
  await f.sync.upload();
  assert.deepEqual(f.remote().bookmarks, before);
});

test('invalid files leave cards and bookmarks intact', async () => {
  for (const bad of [{}, {version:'1.8.2',settings:{},apps:[],bookmarks:[{node:{type:'folder',title:'broken'}}]}]) {
    const f = fixture();
    f.stored.apps = [{id:'keep'}];
    f.setRemote(bad);
    await assert.rejects(f.sync.smartSync());
    assert.deepEqual(f.stored.apps, [{id:'keep'}]);
    assert.equal(f.bar.children.length, 10);
  }
});

test('portable settings omit WebDAV connection details and legacy imports preserve local credentials', async () => {
  const f = fixture({options:{username:'example-user',password:'test-value'}});
  const localSync = structuredClone(f.stored.settings.sync);
  const cfg = await f.sync.buildConfig();
  assert.equal(cfg.settings.sync, undefined);
  cfg.settings.sync = {server:'https://other.invalid', password:'legacy-test-value'};
  await f.sync.applyConfig(cfg);
  assert.deepEqual(f.stored.settings.sync, localSync);
});

test('a concurrent remote edit rejects the write before recording a new baseline', async () => {
  const f = fixture({options:{direction:'up'}});
  f.race();
  await assert.rejects(f.sync.smartSync(), /远端文件已改变/);
  assert.equal(f.stored.settings.lastSyncAt, undefined);
});

test('two extension contexts serialize writes to the shared file', async () => {
  const f = fixture({options:{direction:'up'}});
  await Promise.all([f.sync.upload(), f.instance().upload()]);
  assert.equal(f.peakWrites(), 1);
});

test('restoring into a folder contained in the backup is idempotent', async () => {
  const f = fixture({local:1});
  const dest = folder('20','Archive',[{...f.bar.children[0], id:'archived', parentId:'20',title:'Archive item'}]);
  f.bar.children.push(dest);
  f.stored.settings.bookmarkImportFolder = dest.id;
  for (let i=0;i<3;i++) await f.sync.applyConfig(await f.sync.buildConfig());
  assert.deepEqual(dest.children.map(n=>n.title).sort(), ['Archive item','Page 0']);
});

test('restoring 1,000 siblings reads their target children once', async () => {
  const f = fixture({ local:0, remote:1000 });
  await f.sync.applyConfig(f.remote());
  assert.equal(f.bar.children.length, 1000);
  assert.equal(f.childReads(), 1);
});

test('a small deletion still syncs automatically at the documented 20% boundary', async () => {
  const f = fixture({ local: 10, remote: 8 });
  await f.baseline();
  assert.equal((await f.sync.smartSync()).action, 'downloaded');
  assert.equal(f.bar.children.length, 8);
});

test('moving a whole folder between paths counts even when every URL stays the same', async () => {
  const f = fixture({ local: 10, remote: 10 });
  await f.baseline();
  const root = f.remote().bookmarks[0].node;
  root.children = [folder('remote-folder', 'Relocated', root.children)];
  const result = await f.sync.smartSync();
  assert.equal(result.action, 'big-change');
  assert.equal(result.info.diff.removed, 10);
  assert.equal(f.bar.children.length, 10);
});

test('confirmation expires if a different remote version appears while the dialog is open', async () => {
  const f = fixture();
  await f.baseline();
  const pending = await f.sync.smartSync();
  f.setRemote(structuredClone(f.remote()));
  await assert.rejects(f.sync.resolveConflict('remote', pending.info.revision), /远端状态已改变/);
  assert.equal(f.bar.children.length, 10);
});

test('a failed create during restore leaves the original bookmarks in place', async () => {
  const f = fixture({ local: 10, remote: 9 });
  await f.baseline();
  f.remote().bookmarks[0].node.children[0].title = 'Changed';
  const pending = await f.sync.smartSync();
  assert.equal(pending.action, 'big-change');
  f.bookmarks.create = async () => { throw Error('create unavailable'); };
  await assert.rejects(f.sync.resolveConflict('remote', pending.info.revision), /create unavailable/);
  assert.equal(f.bar.children.length, 10);
  assert.equal(f.bar.children[0].title, 'Page 0');
});

test('force upload overwrites unconditionally without sending precondition headers', async () => {
  const f = fixture({ local: 6, remote: 2, rejectConditionalPut: true });
  f.race();
  const res = await f.sync.upload();
  assert.equal(res.bookmarkCount, 6);
  assert.equal(f.remote().bookmarkCount, 6);
  const puts = f.requests.filter(r => r.method === 'PUT' && r.url.endsWith('/main.json'));
  assert.equal(puts.length, 1);
  assert.equal(puts[0].headers['If-Match'], undefined);
  assert.equal(puts[0].headers['If-Unmodified-Since'], undefined);
  assert.equal(puts[0].headers['If-None-Match'], undefined);
});

test('servers that falsely return 412 for conditional PUT fall back when remote is unchanged', async () => {
  const f = fixture({ local: 7, remote: 2, options: { direction: 'up' }, rejectConditionalPut: true });
  const res = await f.sync.smartSync();
  assert.equal(res.action, 'uploaded');
  assert.equal(f.remote().bookmarkCount, 7);
  const puts = f.requests.filter(r => r.method === 'PUT' && r.url.endsWith('/main.json'));
  assert.equal(puts.length, 2);
  assert.equal(puts[0].headers['If-Match'], '"v2"');
  assert.equal(puts[1].headers['If-Match'], undefined);
});

test('unquoted server ETags are quoted in If-Match headers', async () => {
  const f = fixture({ local: 4, remote: 2, options: { direction: 'up' }, initialTag: 'bare-etag-123' });
  const orig = f.requests;
  const res = await f.sync.smartSync();
  assert.equal(res.action, 'uploaded');
  const firstPut = orig.find(r => r.method === 'PUT' && r.url.endsWith('/main.json'));
  assert.equal(firstPut.headers['If-Match'], '"bare-etag-123"');
});

test('download records probe validators so a subsequent local edit uploads instead of conflicting', async () => {
  const f = fixture({ local: 0, remote: 3, omitGetValidators: true });
  assert.equal((await f.sync.smartSync()).action, 'downloaded');
  assert.equal(f.stored.settings.lastRemoteETag, '"v2"');
  await f.bookmarks.create({ parentId: '1', title: 'New local', url: 'https://example.invalid/new' });
  const next = await f.sync.smartSync();
  assert.equal(next.action, 'uploaded');
  assert.equal(f.remote().bookmarkCount, 4);
});

test('drifting remote ETag with identical content does not trigger false conflict', async () => {
  const f = fixture({ local: 0, remote: 3, driftHeadTag: true, rejectConditionalPut: true });
  assert.equal((await f.sync.smartSync()).action, 'downloaded');
  // Unchanged local + drifting HEAD ETag => in-sync
  assert.equal((await f.sync.checkStatus()).status, 'in-sync');
  assert.equal((await f.sync.smartSync()).action, 'in-sync');
  // Local edit + drifting HEAD ETag => local-newer and uploads cleanly
  await f.bookmarks.create({ parentId: '1', title: 'Edited', url: 'https://example.invalid/edit' });
  assert.equal((await f.sync.checkStatus()).status, 'local-newer');
  // Drift stops before final upload or falls back cleanly
  const up = await f.sync.smartSync();
  assert.equal(up.action, 'uploaded');
  assert.equal(f.remote().bookmarkCount, 4);
});
