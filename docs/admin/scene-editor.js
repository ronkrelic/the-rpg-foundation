/**
 * Stage-one admin maker UI. Uses the existing authenticated API closure; tokens
 * never enter storage. Explicit save only; logout discards drafts and GPU state.
 * Universal dressing room edits detached recipe copies in a reusable library.
 * Creator figures remain read-only. No creator, Night Grove or runtime files are edited.
 * @module admin/scene-editor
 */
import { canonFromRows } from '../runtime/src/storage/canon.js';
/** A fresh PUBLIC snapshot from the same configured API, never private storage. */
export const sceneCanon=rows=>canonFromRows(rows);
import { composeFigure } from '../play/figure.js';
import { loadTravelers } from '../play/night-grove/logic.js';
import { newScene,copy,validateScene,addEntity,placement,editorSnapshot } from './scene-model.js';
import { createSceneWorld } from './scene-world.js';
import { createEditorView } from './scene-view.js';
import { mountAppearanceEditor } from './appearance-editor.js';
import { assignAppearance,validateRecipe } from './appearance-model.js';
const el=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
/** One mount per admin session; its returned disposer is called BEFORE logout. */
export function mountSceneEditor(root,api,canon){
 let data=newScene(),id=null,revision=0,selected=null,mode='select',dirty=false,world=null,view=null,dead=false,busy=false,elapsed=0,previous=null,frame=0;
 let dressing=null,dressingOpen=false,previewRecipe=null;const dressingRoot=el('div');
 const keys=new Set(),records=new Map();
 const title=el('h2','Scene editor'),notice=el('p','Public canon scenes · one playable place per record. No undo in v1. Save explicitly.');notice.setAttribute('aria-live','polite');
 const tools=el('div'),fields=el('div'),inspector=el('div'),canvas=el('canvas'),readout=el('p'),name=el('input'),list=el('select'),entityList=el('select'),travelerList=el('select'),grid=el('input');
 canvas.style.cssText='display:block;width:100%;height:440px;max-height:65vh;touch-action:none;border:1px solid var(--line)';canvas.tabIndex=0;canvas.setAttribute('aria-label','Scene viewport. Use placement mode then click the ground. Numeric controls are an alternative to dragging.');
 tools.className='workshop-bar';fields.className='dial-grid';inspector.className='dial-grid';readout.setAttribute('aria-live','polite');
 const controls=el('div'),playControls=el('div');
 function label(text,input){const l=el('label',text);l.append(input);return l;}
 function button(text,run,parent=tools){const b=el('button',text);b.type='button';b.onclick=()=>Promise.resolve().then(run).catch(e=>say(e.message));parent.append(b);return b;}
 function say(text){if(!dead)notice.textContent=text;}
 function option(select,value,text){const o=el('option',text);o.value=value;select.append(o);}
 function changed(){dirty=true;name.value=data.name;paint();}
 function chosen(){return data.entities.find(e=>e.id===selected);}
 function paint(){if(dead)return;if(dressingOpen&&previewRecipe){view?.render({entities:[{identity:'appearance-preview',appearance:previewRecipe,position:{x:0,y:0,z:0},rotation:{x:0,y:0,z:0}}]},null,'appearance-preview',null);return;}view?.render(world?world.snapshot():editorSnapshot(data),world?.player??null,selected,data.spawn);}
 function guard(){if(dressingOpen)throw Error('Close the dressing room first.');if(world)throw Error('Return to editing first.');if(busy)throw Error('Wait for the current request.');}
 function leave(){return !dirty||globalThis.confirm('Discard unsaved scene edits? No undo is available.');}
 function stop(){world=null;keys.clear();elapsed=0;previous=null;controls.hidden=false;inspector.hidden=false;name.disabled=false;list.disabled=false;paint();say('Editing resumed. Playtest changed no canon or traveler records.');}
 async function work(fn){guard();busy=true;try{return await fn();}finally{busy=false;}}
 async function reload(){const result=await api('/canon/scenes');if(dead)return;records.clear();list.replaceChildren();option(list,'','Choose a saved scene');for(const r of result.scenes){records.set(r.id,r);option(list,r.id,r.scene.name+' · revision '+r.revision);}if(id)list.value=id;}
 function shelves(){
  entityList.replaceChildren();option(entityList,'','Select an entity');for(const e of data.entities)option(entityList,e.id,e.name+' · '+e.id);entityList.value=selected??'';
 }
 function numeric(parent,text,value,run,step='.5'){const n=el('input');n.type='number';n.step=step;n.value=String(value);n.onchange=()=>{try{guard();const value=Number(n.value);if(!Number.isFinite(value)||Math.abs(value)>10000)throw Error('Finite transform required (±10000).');run(value);changed();}catch(e){say(e.message);}};parent.append(label(text,n));return n;}
 function inspect(){
  shelves();inspector.replaceChildren();const e=chosen();if(!e)return;
  const n=el('input');n.value=e.name;n.maxLength=100;n.onchange=()=>{try{guard();e.name=n.value;changed();shelves();}catch(err){say(err.message);}};inspector.append(label('Entity name',n));
  for(const k of ['x','y','z'])numeric(inspector,'Position '+k,e.position[k],v=>e.position[k]=v);
  for(const k of ['x','y','z'])numeric(inspector,'Rotation '+k+' (radians)',e.rotation[k],v=>e.rotation[k]=v,'.05');
  numeric(inspector,'Movement speed',e.speed,v=>{if(v<0||v>100)throw Error('Speed 0–100');e.speed=v;},'.1');
  const appearance=el('select');for(const k of Object.keys(data.recipes))option(appearance,k,k);appearance.value=e.appearance;appearance.onchange=()=>{try{guard();e.appearance=appearance.value;changed();}catch(err){say(err.message);}};inspector.append(label('Assign existing appearance',appearance));
  const behavior=el('select');option(behavior,'','No behavior');for(const k of Object.keys(data.behaviors))option(behavior,k,k);behavior.value=e.behavior??'';behavior.onchange=()=>{try{guard();e.behavior=behavior.value||null;if(e.behavior&&!e.poolKeys.includes(data.behaviors[e.behavior].profile.poolKey))e.poolKeys.push(data.behaviors[e.behavior].profile.poolKey);changed();inspect();}catch(err){say(err.message);}};inspector.append(label('Assign behavior profile',behavior));
  const pools=el('fieldset');pools.append(el('legend','Wire authored pools (maximum remains StatBlock-owned)'));
  for(const p of data.pools){const n=el('input');n.type='checkbox';n.checked=e.poolKeys.includes(p.key);n.onchange=()=>{try{guard();if(!n.checked&&e.behavior&&data.behaviors[e.behavior].profile.poolKey===p.key)throw Error('Assigned behavior requires this pool.');e.poolKeys=n.checked?[...e.poolKeys,p.key]:e.poolKeys.filter(k=>k!==p.key);changed();}catch(err){n.checked=!n.checked;say(err.message);}};pools.append(label(p.name+' · '+p.key,n));}inspector.append(pools);
  button('Remove selected entity',()=>{guard();data.entities=data.entities.filter(x=>x.id!==selected);selected=null;changed();inspect();},inspector);
 }
 /** Dressing edits a detached copy; only explicit assignment changes scene data. */
 function openDressing(){guard();const e=chosen();dressingOpen=true;dressing=mountAppearanceEditor(dressingRoot,api,{recipe:e?data.recipes[e.appearance]:{pieces:[]},preview:r=>{previewRecipe=validateRecipe(r);paint();},assign:r=>{if(dead)return;const target=chosen();if(!target)throw Error('Close and select an entity before assigning.');data=validateScene(assignAppearance(data,target.id,r));changed();inspect();},close:()=>{dressingOpen=false;dressing=null;previewRecipe=null;paint();}});}
 button('Appearance dressing room',openDressing);
 name.value=data.name;name.maxLength=100;name.onchange=()=>{try{guard();data.name=name.value;changed();}catch(e){say(e.message);}};
 grid.type='number';grid.min='.05';grid.max='10';grid.step='.05';grid.value='.5';const snapSize=()=>{const n=Number(grid.value);if(!Number.isFinite(n)||n<.05||n>10)throw Error('Grid must be .05–10 units');return n;};
 button('New scene',()=>{guard();if(!leave())return;data=newScene();id=null;revision=0;selected=null;dirty=false;name.value=data.name;spawnFields();inspect();paint();});
 button('Open scene',()=>work(async()=>{if(!leave())return;const target=list.value;if(!target)return;say('Loading current public canon…');const r=await api('/canon/scenes/'+encodeURIComponent(target));if(dead)return;data=validateScene(r.scene);id=r.id;revision=r.revision;selected=null;dirty=false;name.value=data.name;spawnFields();inspect();paint();say('Opened current canon revision '+revision);}));
 button('Reload scene list',reload);
 button('Save scene / rename',()=>work(async()=>{const sent=validateScene(data);const r=await api('/admin/scenes','POST',{id,revision,scene:sent});if(dead)return;id=r.id;revision=r.revision;data=validateScene(r.scene);dirty=false;await reload();say('Saved to public canon · revision '+revision+'. Existing running worlds are not hot-reloaded.');}));
 button('Delete saved scene',()=>work(async()=>{if(!id)throw Error('Open a saved scene first.');if(!globalThis.confirm('Delete this public scene permanently? No undo.'))return;await api('/admin/scenes/'+encodeURIComponent(id),'DELETE',{revision});if(dead)return;id=null;revision=0;data=newScene();selected=null;dirty=false;name.value=data.name;spawnFields();inspect();paint();await reload();say('Deleted public scene. Seed canon and private records unchanged.');}));
 fields.append(label('Saved scenes',list),label('Scene name (rename then save)',name));
 function spawnFields(){const old=fields.querySelector('[data-spawn]');old?.remove();const box=el('fieldset');box.dataset.spawn='true';box.append(el('legend','Traveler spawn'));for(const k of ['x','y','z'])numeric(box,k,data.spawn[k],v=>data.spawn[k]=v);fields.append(box);}
 const modeSelect=el('select');for(const value of ['select','place','move','rotate','orbit'])option(modeSelect,value,value);modeSelect.onchange=()=>{mode=modeSelect.value;};
 entityList.onchange=()=>{selected=entityList.value||null;inspect();paint();};controls.append(label('Viewport tool',modeSelect),label('Grid size',grid),label('Entity',entityList));
 button('Place at origin',()=>{guard();selected=addEntity(data,{x:0,z:0},snapSize()).id;changed();inspect();},controls);
 button('Orbit left',()=>view?.orbit(.2),playControls);button('Orbit right',()=>view?.orbit(-.2),playControls);button('Zoom in',()=>view?.zoom(.85),playControls);button('Zoom out',()=>view?.zoom(1.15),playControls);
 const travelers=(()=>{try{return loadTravelers(canon,{getItem:k=>globalThis.localStorage.getItem(k)});}catch{return [];}})();
 for(const t of travelers)option(travelerList,t.id,t.name+' · '+t.race);
 // Add only an explicitly assigned existing figure, not every saved traveler:
 // unrelated creator records must not inflate a public scene or its size budget.
 button('Assign selected traveler appearance',()=>{guard();const e=chosen();if(!e)throw Error('Select an entity first.');const t=loadTravelers(canon,{getItem:k=>globalThis.localStorage.getItem(k)}).find(t=>t.id===travelerList.value);if(!t)throw Error('No saved traveler. Create one in the creator first.');const recipe=composeFigure(t,canon),key='saved-'+t.id;const candidate=copy(data);candidate.recipes[key]=recipe;candidate.entities.find(v=>v.id===e.id).appearance=key;data=validateScene(candidate);changed();inspect();},playControls);
 button('Playtest current draft',()=>{guard();const current=loadTravelers(canon,{getItem:k=>globalThis.localStorage.getItem(k)}).find(t=>t.id===travelerList.value);if(!current){say('No saved traveler. Create one in the creator, then return; creator records are read-only here.');return;}world=createSceneWorld(validateScene(data),current,canon);keys.clear();previous=null;elapsed=0;controls.hidden=true;inspector.hidden=true;name.disabled=true;list.disabled=true;say('Playtest · WASD movement · orbit/zoom · Escape returns. Nothing is saved.');paint();},playControls);
 button('Return to editing (Escape)',stop,playControls);playControls.append(label('Saved traveler',travelerList));
 const creator=el('a','Open creator');creator.href='../play/';playControls.append(creator);
 for(const [key,text] of [['w','Forward'],['a','Left'],['s','Back'],['d','Right']]){const b=button(text,()=>{if(world)world.step(new Set([key]));},playControls);b.onpointerdown=e=>{if(!world)return;keys.add(key);b.setPointerCapture(e.pointerId);};for(const type of ['pointerup','pointercancel','lostpointercapture'])b.addEventListener(type,()=>keys.delete(key));}
 const hints=el('p','Place: click ground. Select: click figure or list. Move: drag on ground (snapped). Rotate: horizontal drag changes yaw; numeric XYZ fields use radians. Orbit tool drags camera; wheel zooms. Gold ring marks spawn. No undo.');
 root.append(title,notice,tools,fields,controls,hints,canvas,dressingRoot,inspector,playControls,readout);
 spawnFields();inspect();
 try{view=createEditorView(canvas,{state:()=>({play:!!world||dressingOpen,mode,selected,rotation:chosen()?.rotation.y??0}),select:id=>{selected=id;inspect();paint();},place:p=>{guard();selected=addEntity(data,p,snapSize()).id;changed();inspect();},move:(id,p)=>{guard();const e=data.entities.find(e=>e.id===id);if(e){const next=placement(p,snapSize());next.y=e.position.y;e.position=next;changed();inspect();}},rotate:(id,y)=>{guard();const e=data.entities.find(e=>e.id===id);if(e){e.rotation.y=y;changed();inspect();}}});paint();}catch(e){say('Viewport unavailable: '+e.message+'. Numeric authoring still works.');}
 const editing=e=>['INPUT','SELECT','TEXTAREA'].includes(e.target.tagName);
 const down=e=>{if(root.hidden)return;if(e.key==='Escape'&&world){stop();return;}const k=e.key.toLowerCase();if(world&&!editing(e)&&['w','a','s','d'].includes(k)){e.preventDefault();keys.add(k);}};
 const up=e=>keys.delete(e.key.toLowerCase()),blur=()=>{keys.clear();previous=null;};
 addEventListener('keydown',down);addEventListener('keyup',up);addEventListener('blur',blur);
 function animate(now){if(dead)return;if(root.hidden||document.hidden){keys.clear();previous=null;}else if(world){if(previous!==null)elapsed+=Math.min(250,Math.max(0,now-previous));while(elapsed>=data.tick){world.step(keys);elapsed-=data.tick;}paint();const p=world.snapshot().entities.find(e=>e.identity===world.player);readout.textContent='Traveler pools: '+Object.entries(p.pools).map(([k,v])=>k+' '+v.current+' / '+v.max).join(' · ');previous=now;}frame=requestAnimationFrame(animate);}
 frame=requestAnimationFrame(animate);reload().catch(e=>say(e.message));
 return {dispose(){dead=true;dressing?.dispose();world=null;keys.clear();cancelAnimationFrame(frame);view?.dispose();removeEventListener('keydown',down);removeEventListener('keyup',up);removeEventListener('blur',blur);root.replaceChildren();}};
}
