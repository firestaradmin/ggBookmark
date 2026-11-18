const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const document = { addEventListener() {}, getElementById() {}, querySelector() {} };

// Expose the page's handlers inside the VM without shipping a debug API in the extension.
function loadPage(file, context, bindings) {
  const source = script(file);
  const end = source.lastIndexOf('})();');
  vm.runInContext(source.slice(0, end) + bindings + '\n' + source.slice(end), context);
}

test('undo restores only successful deletions and retains the original position', async () => {
  const node = (id, index) => ({id, index, parentId:'1', type:'bookmark', title:id, url:'https://example.invalid/' + id});
  const nodes = [node('A',0), node('B',1)];
  const read = async id => structuredClone(nodes.filter(n => n.id === id));
  const remove = async id => { if (id === 'B') throw Error('read only'); nodes.splice(nodes.findIndex(n => n.id === id), 1); };
  const bookmarks = { get:read, getSubTree:read, remove, removeTree:remove,
    create:async data => {const n={...data,id:'new'}; nodes.splice(data.index ?? nodes.length,0,n); return n;} };
  const window = {}; window.parent = window;
  const c = vm.createContext({ window, document, GG:{api:{bookmarks},toast:{show(){}}}, confirm:()=>true });
  loadPage('pages/organizer/organizer.js', c,
    'panels=[{id:"p",selection:new Set(["A","B"])}]; refresh=async()=>{}; updateToolbar=()=>{}; window.handlers={deleteSelected,undo};');
  await window.handlers.deleteSelected();
  assert.deepEqual(nodes.map(n=>n.title), ['B']);
  await window.handlers.undo();
  assert.deepEqual(nodes.map(n=>n.title), ['A','B']);
});

test('a burst of folder changes shares one tree read among all visible selection cards', async () => {
  const tree = [{ children: Array.from({ length: 10000 }, (_, i) => ({
    id: String(i), title: 'Example', url: 'https://example.invalid/' + i
  })) }];
  let reads = 0, indexed = 0;
  const GG = { api: { bookmarks: { getTree: async () => { reads++; return tree; } } } };
  const window = { GG }, card = { isConnected: false };
  const grid = { querySelector: () => card };
  const page = { ...document, querySelector: selector => selector === '#grid' ? grid : null };
  const timers = [];
  const context = vm.createContext({
    window, document: page, GG, CSS: { escape: value => value },
    setTimeout: callback => timers.push(callback)
  });
  vm.runInContext(script('lib/card-bookmarks.js'), context);
  const indexById = GG.CardBookmarks.indexById;
  GG.CardBookmarks.indexById = roots => { indexed++; return indexById(roots); };
  loadPage('pages/newtab/newtab.js', context,
    'state.apps=Array.from({length:10},(_,i)=>({id:"c"+i,sourceMode:"selection"})); window.refresh=refreshCardsForFolder;');
  for (let i = 0; i < 20; i++) window.refresh('1');
  assert.equal(timers.length, 1);
  await timers[0]();
  assert.equal(reads, 1);
  assert.equal(indexed, 1);
});

test('favicon eviction respects old page entries and reads the full store only for migration', async () => {
  const data={'favicon:source:legacy':'x'.repeat(65536), settings:{theme:'dark'}};
  let scans=0;
  const storage={
    get:async k=>{if(k===null){scans++;return {...data};}return {[k]:data[k]};},
    set:async patch=>Object.assign(data,patch),
    remove:async keys=>[].concat(keys).forEach(k=>delete data[k])
  };
  for(let i=0;i<64;i++) {
    const GG={api:{storage}}, window={GG};
    const c=vm.createContext({GG,window,document,navigator:{locks:{request:(_,run)=>run()}}});
    vm.runInContext(script('js/shared.js'),c);
    await c.favStore('favicon:source:host'+i,'x'.repeat(65536));
  }
  const size=Object.entries(data).reduce((sum,[k,v])=>sum+(k.startsWith('favicon:')?v.length:0),0);
  assert.ok(size<=3*1024*1024);
  assert.equal(data['favicon:source:legacy'],undefined);
  assert.equal(scans,1);
  assert.deepEqual(data.settings,{theme:'dark'});
});
