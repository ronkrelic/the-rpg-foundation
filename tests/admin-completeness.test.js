/**
 * Executing admin completeness seams: real DOM event handlers against a fake API.
 * No browser layout, GPU or authenticated local-server claim is made here.
 * @module tests/admin-completeness
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {nativeDocument,descendants} from './creator-dom-helper.js';
import * as model from '../docs/admin/model.js';
import {mountCanonEditor,editorKinds} from '../docs/admin/canon-editor.js';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const seed=()=>({kind:'birth-stat',id:'maker-field',data:{label:'Maker field',base:2},revision:4,genesis:true});
/** Restore globals even after a failed assertion; tests in this file are serial. */
async function editorTest(work,client){
 const old=globalThis.document,confirm=globalThis.confirm,doc=nativeDocument();globalThis.document=doc;globalThis.confirm=()=>true;
 const root=doc.createElement('section'),calls=[];let rows=[seed()];
 const api=async(path,method='GET',data)=>{calls.push({path,method,data:structuredClone(data)});if(client)return client(path,method,data);
  if(method==='POST'){const row={...data,revision:data.revision+1,genesis:data.revision!==0};rows=[...rows.filter(r=>r.id!==row.id),row];return row;}
  if(method==='DELETE'){rows=rows.filter(r=>!path.endsWith('/'+r.id));return {deleted:true};}
  return {kinds:['birth-stat','birth-race'],rows:structuredClone(rows)};};
 const mounted=mountCanonEditor(root,api,{scope:'birth-stat',title:'Stat bases'});
 const nodes=()=>descendants(root),find=(tag,n=0)=>nodes().filter(e=>e.tag===tag)[n],button=text=>nodes().find(e=>e.tag==='button'&&e.textContent===text);
 try{await tick();await work({root,calls,find,button,mounted,nodes,doc});}finally{mounted.dispose();globalThis.document=old;globalThis.confirm=confirm;}
}
test('admin completeness: empty scoped shelves support first creation without borrowing another area',()=>{
 assert.deepEqual(editorKinds(['birth-stat','birth-race'],'birth-stat'),['birth-stat']);
 assert.deepEqual(editorKinds(['faction-ranks','faction-standing','talent-points'],'factions'),['factions','faction-ranks','faction-standing']);
 assert.deepEqual(editorKinds([],'items'),['items']);
 assert.deepEqual(editorKinds(['a','b']),['a','b']);
 assert.equal(model.TABS.filter(t=>t.kind).length,16);
});
test('admin completeness: existing-row save sends exact identity and current revision through the real handler',async()=>{
 await editorTest(async({find,button,calls})=>{
  const list=find('select',1);list.value='maker-field';list.listeners.change();
  assert.equal(find('input',0).disabled,true);assert.equal(find('input',1).disabled,true);
  find('textarea').value=JSON.stringify({label:'Changed',base:3});button('Save canon').click();await tick();
  const writes=calls.filter(c=>c.method==='POST');assert.equal(writes.length,1);assert.deepEqual(writes[0].data,{kind:'birth-stat',id:'maker-field',revision:4,data:{label:'Changed',base:3}});
  assert.equal(button('Delete owner-created row').disabled,true);
 });
});
test('admin completeness: owner-created row can be created then explicitly deleted using its saved revision',async()=>{
 await editorTest(async({find,button,calls})=>{
  find('input',1).value='maker-new';find('textarea').value='{"enabled":true}';button('Save canon').click();await tick();
  assert.equal(calls.find(c=>c.method==='POST').data.revision,0);assert.equal(button('Delete owner-created row').disabled,false);
  button('Delete owner-created row').click();await tick();const deletion=calls.find(c=>c.method==='DELETE');assert.equal(deletion.path,'/admin/canon/definitions/birth-stat/maker-new');assert.deepEqual(deletion.data,{revision:1,confirm:true});
 });
});
test('admin completeness: rejected conflicted write retains draft and never retries automatically',async()=>{
 await editorTest(async({find,button,calls,nodes})=>{
  find('select',1).value='maker-field';find('select',1).listeners.change();find('textarea').value='{"base":9}';button('Save canon').click();await tick();
  assert.equal(calls.filter(c=>c.method==='POST').length,1);assert.equal(find('textarea').value,'{"base":9}');assert.ok(nodes().some(n=>n.textContent.includes('Reopen a conflicted row')));assert.equal(find('textarea').disabled,false);
 },async(path,method)=>{if(method==='POST')throw Error('Canon changed or deleted.');return {kinds:['birth-stat'],rows:[seed()]};});
});
test('admin completeness: busy load locks controls and disposal ignores a late response',async()=>{
 let resolve;
 await editorTest(async({find,button,mounted,root})=>{
  assert.equal(find('textarea').disabled,true);assert.equal(button('New row').disabled,true);mounted.dispose();resolve({kinds:['birth-stat'],rows:[seed()]});await tick();assert.deepEqual(root.children,[]);
 },()=>new Promise(done=>{resolve=done;}));
});
test('admin completeness: declining discard restores the selected row and kind',async()=>{
 await editorTest(async({find,button})=>{
  const list=find('select',1),filter=find('select');list.value='maker-field';list.listeners.change();find('textarea').value='{"base":99}';globalThis.confirm=()=>false;
  list.value='';list.listeners.change();assert.equal(list.value,'maker-field');filter.value='birth-race';filter.listeners.change();assert.equal(filter.value,'birth-stat');assert.equal(find('textarea').value,'{"base":99}');
  button('New row').click();assert.equal(find('input',1).value,'maker-field');
 });
});
test('admin completeness: disconnected shell builds all 28 tab panels with instructions instead of fake data',()=>{
 const doc=nativeDocument(),create=doc.createElement;doc.createElement=tag=>{const node=create(tag);node.tagName=tag.toUpperCase();return node;};
 const ids=new Map(['panel','notice'].map(id=>[id,doc.createElement('div')]));ids.get('panel').append(doc.createElement('section'),doc.createElement('section'));
 doc.getElementById=id=>ids.get(id);doc.querySelector=()=>doc.createElement('div');doc.documentElement=doc.createElement('html');
 const context={document:doc,addEventListener(){},clearInterval(){},...model,CORE_TABS:model.TABS,mountCanonEditor:root=>({dispose(){root.replaceChildren();}})};
 runInNewContext(read('docs/admin/ui.js').replace(/^import .*;$/gm,''),context);
 const nodes=descendants(ids.get('panel')),panels=nodes.filter(n=>n.attributes.role==='tabpanel');assert.equal(panels.length,28);
 for(const panel of panels){if(panel.id==='screen-settings')continue;assert.ok(descendants(panel).some(n=>n.textContent.includes('No API connected.')),panel.id);assert.ok(descendants(panel).some(n=>n.tag==='a'&&n.textContent==='Local-run instructions'),panel.id);}
 assert.ok(context.canonWorkshop);context.canonWorkshop.clear();
});
test('admin completeness: session expiry, bounded API requests and isolated scene loading remain explicit',()=>{
 const html=read('docs/admin/index.html'),ui=read('docs/admin/ui.js'),scene=read('docs/admin/scene-editor.js');
 for(const text of ['clearTimeout(expiryTimer)','Session expired or revoked.','signal: AbortSignal.timeout(10000)','No API configured? Local-run instructions',"'wasm-unsafe-eval'"])assert.ok(html.includes(text),text);
 assert.equal(ui.includes("import {mountSceneEditor} from './scene-editor.js'"),false);
 assert.ok(ui.includes("import('./scene-editor.js')"));assert.ok(ui.includes("client('/canon/definitions')"));assert.ok(ui.includes('current!==epoch||client!==api'));
 assert.ok(scene.includes('mountSceneEditor(root,api,canon)'));assert.equal(scene.includes("import { canon } from '../runtime/src/storage/default-canon.js'"),false);
});

test('admin completeness: startup-policy tabs really read refresh and dispose their API views',async()=>{
 const doc=nativeDocument(),create=doc.createElement;doc.createElement=tag=>{const node=create(tag);node.tagName=tag.toUpperCase();return node;};
 const ids=new Map(['panel','notice'].map(id=>[id,doc.createElement('div')]));ids.get('panel').append(doc.createElement('section'),doc.createElement('section'));
 doc.getElementById=id=>ids.get(id);doc.querySelector=()=>doc.createElement('div');doc.documentElement=doc.createElement('html');
 const context={document:doc,addEventListener(){},...model,CORE_TABS:model.TABS,mountCanonEditor:root=>({dispose(){root.replaceChildren();}})};
 runInNewContext(read('docs/admin/ui.js').replace(/^import .*;$/gm,''),context);
 let reads=0;context.canonWorkshop.open(async path=>{
  if(path==='/admin/configuration'){reads++;return {editable:false,maxSessions:17};}
  return {rows:[],systems:[],files:[],kinds:[]};
 });await tick();
 const panel=id=>descendants(ids.get('panel')).find(n=>n.id==='screen-'+id);
 for(const id of ['sessions','server'])assert.ok(descendants(panel(id)).some(n=>n.tag==='pre'&&n.textContent.includes('17')),id);
 assert.equal(reads,2);descendants(panel('sessions')).find(n=>n.textContent==='Refresh startup configuration').click();await tick();assert.equal(reads,3);
 context.canonWorkshop.clear();assert.ok(descendants(panel('server')).some(n=>n.textContent.includes('No API connected.')));
});
