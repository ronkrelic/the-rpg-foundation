/**
 * Thin DOM lesson for the local maker's desk. Reuses the existing login/API
 * closure through a narrow hook; no second credentials or session mechanism.
 * All canon text enters through textContent. Input edits remain memory-only; explicit approval uses the connected trusted
 * local server. The panel never commits or pushes.
 * @module admin-ui/ui
 */
import {TABS as CORE_TABS, PREVIEW_KINDS, leaves, createDraftBook, nextTab, createTheme, createApproval} from './model.js';
import {mountCanonEditor} from './canon-editor.js';
// Keep all 26 existing menu definitions intact; append one independent maker tab.
const TABS=[...CORE_TABS,{id:'scenes',title:'Scene editor',group:'World maker',description:'Place, wire and playtest public canon scenes.'},{id:'canon',title:'Canon',group:'World maker',description:'Edit generic living definitions without changing genesis SQL.'}];
let sceneEditor=null,canonEditor=null;
// Mounted editors survive snapshot refreshes; logout disposes every session owner.
const areaEditors=new Map();
const API_HELP='No API connected. Start NODE_ENV=development RPG_DEV_ADMIN=1 node server/local-admin.js, then sign in with API origin http://127.0.0.1:8787. No edits have been saved.';
function connectionHelp(screen){screen.append(el('p',API_HELP,'boundary'));const link=el('a','Local-run instructions');link.href='https://github.com/thefoundationsofgaming/the-rpg-foundation/blob/main/README.md';screen.append(link);}
const $=id=>document.getElementById(id);
const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
const button=(text,run,cls)=>{const b=el('button',text,cls);b.type='button';b.addEventListener('click',run);return b;};
globalThis.addEventListener('offline',()=>approval?.disconnect());
const panel=$('panel'), original=[...panel.children], book=createDraftBook();
let snapshot=null, api=null, approval=null, heartbeat=null, epoch=0, active='desk';
const themeButton=button('Switch to light theme',()=>toggleTheme(),'theme-toggle');
let storage;try{storage=globalThis.localStorage;}catch{}
const toggleTheme=createTheme(document.documentElement,storage,themeButton);
// Keep the existing explicit API-origin field: Pages connects to the local API.
// No automatic login, guessed origin or credential storage is introduced.
const themeCorner=el('div',undefined,'theme-corner');themeCorner.append(themeButton);document.querySelector('header .wrap').append(themeCorner);
const shell=el('div',undefined,'workshop'), mast=el('section',undefined,'workshop-mast');
mast.append(el('div','The RPG Foundation / BEHIND THE WORLD','eyebrow'),el('h1','The maker’s desk.'),el('p','Shape the world deliberately. Nothing changes behind your back.','lede'));
const session=original.shift();session.classList.add('session-strip');
// Keep connection/expiry details available without crowding every small screen.
const sessionDetails=el('details',undefined,'session-details');sessionDetails.append(el('summary','Session & connection details'));
for(const node of [...session.children])if(node.tagName!=='BUTTON')sessionDetails.append(node);
session.prepend(el('span','Admin session','session-label'));session.append(sessionDetails);mast.append(session);
const bar=el('div',undefined,'workshop-bar'), state=el('span','Waiting for canon…','subtle');
const reviewButton=button('Review drafts (0)',()=>select('review',true),'primary');
const reloadButton=button('Reload living canon',()=>load());bar.append(state,reloadButton,reviewButton);
const layout=el('div',undefined,'workshop-layout'), nav=el('div',undefined,'workshop-nav'), content=el('div',undefined,'workshop-content');
nav.setAttribute('role','tablist');nav.setAttribute('aria-label','Maker control areas');nav.setAttribute('aria-orientation','vertical');
const tabs=new Map(),screens=new Map();
let group='';
for(const [index,tab] of TABS.entries()) {
 if(group!==tab.group){group=tab.group;const h=el('div',group,'nav-group');h.setAttribute('role','presentation');nav.append(h);}
 const b=button(tab.title,()=>select(tab.id));b.id='tab-'+tab.id;b.setAttribute('role','tab');b.setAttribute('aria-controls','screen-'+tab.id);
 b.addEventListener('keydown',event=>{if(['ArrowDown','ArrowUp','ArrowRight','ArrowLeft','Home','End'].includes(event.key)){event.preventDefault();const target=TABS[nextTab(index,event.key,TABS.length)].id;tabs.get(target).focus();}});
 const screen=el('section',undefined,'workshop-screen');screen.id='screen-'+tab.id;screen.setAttribute('role','tabpanel');screen.setAttribute('aria-labelledby',b.id);screen.tabIndex=0;
 screens.set(tab.id,screen);tabs.set(tab.id,b);nav.append(b);content.append(screen);
}
// A native grouped area picker replaces the long horizontal tab ribbon on phones.
const areaPicker=el('label','CONTROL AREA','area-picker'),areaSelect=el('select');areaSelect.setAttribute('aria-label','Choose control area');
let optionGroup;for(const tab of TABS){if(!optionGroup||optionGroup.label!==tab.group){optionGroup=el('optgroup');optionGroup.label=tab.group;areaSelect.append(optionGroup);}const option=el('option',tab.title);option.value=tab.id;optionGroup.append(option);}
areaSelect.addEventListener('change',()=>select(areaSelect.value));areaPicker.append(areaSelect);
layout.append(nav,content);shell.append(mast,bar,areaPicker,layout);panel.replaceChildren(shell);
// Move, do not duplicate, the already-wired account forms and lists.
const accountContents=el('div');accountContents.append(...original);
/** Separate selection and keyboard focus; native Enter/Space activates buttons. */
function select(id,focus=false) {
 active=id;shell.dataset.active=id;areaSelect.value=id;
 for(const tab of TABS){const on=tab.id===id,b=tabs.get(tab.id);b.setAttribute('aria-selected',String(on));b.tabIndex=on?0:-1;screens.get(tab.id).hidden=!on;}
 if(focus)screens.get(id).focus();
}
function say(text){$('notice').textContent=text;}
function badge(text){return el('span',text,'badge');}
/** Work with exact JSON leaves. Field labels translate existing stat IDs to canon labels. */
function label(path,kind) {
 const names={label:'Display name',base:'Base value',adjustments:'Stat adjustment',colors:'Color shelf',shape:'Shape recipe',default:kind==='character-slots'?'Characters per account':'Suggested value',hair:'Hair',shirt:'Shirt',pants:'Pants',shoes:'Shoes',min:'Minimum',max:'Maximum'};
 return path.map(part=>/^\d+$/.test(part)?(path.includes('colors')?'Swatch ':'Entry ')+(Number(part)+1):snapshot?.rows.find(r=>r.kind==='birth-stat'&&r.id===part)?.data.label??names[part]??part.replaceAll('-',' ')).join(' · ');
}
function rowCard(row,preview) {
 const card=el('article',undefined,'canon-card');card.append(el('h3',row.data.label??row.id),el('code',row.kind+' / '+row.id));
 if(!preview){const list=el('dl',undefined,'read-grid');for(const leaf of leaves(row.data)){const term=el('div');term.append(el('dt',label(leaf.path,row.kind)));const value=el('dd',leaf.value===null?'Unbounded (authored null)':String(leaf.value));if(typeof leaf.value==='string'&&/^#[0-9a-f]{6}$/i.test(leaf.value)){const chip=el('span',undefined,'read-chip');chip.style.backgroundColor=leaf.value;chip.setAttribute('aria-hidden','true');value.prepend(chip);}term.append(value);list.append(term);}if(!list.children.length)card.append(el('p','Empty authored object. No defaults have been invented.','subtle'));else card.append(list);return card;}
 const form=el('form',undefined,'dial-grid'), fields=[];
 if(['creator-palette','creator-skin'].includes(row.kind))form.classList.add('palette-grid');
 if(['birth-race','birth-class'].includes(row.kind))form.classList.add('adjustment-grid');
 const draft=book.list().find(r=>r.kind===row.kind&&r.id===row.id);
 const value=draft?.proposed??row.data;
 for(const leaf of leaves(value)) {
  const wrap=el('label',undefined,'dial'),title=el('span',label(leaf.path,row.kind)),input=el('input');
  input.type=typeof leaf.value==='number'?'number':'text';if(input.type==='number')input.step='1';
  input.value=String(leaf.value);input.required=true;input.autocomplete='off';
  input.setAttribute('aria-label',(row.data.label??row.id)+' · '+label(leaf.path,row.kind));
  wrap.append(title);
  if(typeof leaf.value==='string'&&/^#[0-9a-f]{6}$/i.test(leaf.value)) {
   const chip=el('span',undefined,'color-chip');chip.style.backgroundColor=leaf.value;chip.setAttribute('aria-hidden','true');wrap.append(chip);
   input.pattern='#[0-9a-fA-F]{6}';input.addEventListener('input',()=>{if(/^#[0-9a-f]{6}$/i.test(input.value))chip.style.backgroundColor=input.value;});
  }
  wrap.append(input);form.append(wrap);fields.push({...leaf,input});
 }
 const submit=el('button','Draft this change','primary');submit.type='submit';form.append(submit);
 form.addEventListener('submit',event=>{event.preventDefault();try{
  const proposed=JSON.parse(JSON.stringify(row.data));
  for(const f of fields){let cursor=proposed;for(const part of f.path.slice(0,-1))cursor=cursor[part];cursor[f.path.at(-1)]=typeof f.value==='number'?(f.input.value.trim()===''?NaN:Number(f.input.value)):f.input.value;}
  book.stage(row,proposed);renderReview();say('Draft preview updated. No canon file was changed. Open Review drafts to compare.');
 }catch(error){say(error.message+' No canon file was changed.');}});
 card.append(form);return card;
}
/** Explicit old/new table, including row identity, never a generic success toast. */
function renderReview() {
 const screen=screens.get('review');screen.replaceChildren(el('div','DRAFT & APPROVAL','eyebrow'),el('h2','Review before the world changes.'));if(!api){connectionHelp(screen);return;}
 screen.append(el('p','LEGACY PREVIEW ONLY — writing SQL has been retired. Use the Canon tab to edit living definitions. Draft previews are held in this tab only. Reloading, logging out or reloading canon discards them. The retired approval path cannot write SQL or mirrors.','boundary'));
 const drafts=book.list();reviewButton.textContent='Review drafts ('+drafts.length+')';
 if(!drafts.length)screen.append(el('p','No draft previews yet. Change a field, then choose “Draft this change”.','empty-state'));
 for(const row of drafts){const card=el('article',undefined,'canon-card');card.append(el('h3',row.data.label??row.id),el('code',row.kind+' / '+row.id));
  const table=el('table'),head=el('thead'),tr=el('tr');for(const title of ['Canon field','Current value','Proposed value']){const th=el('th',title);th.scope='col';tr.append(th);}head.append(tr);table.append(head);const body=el('tbody');
  const before=leaves(row.data),after=leaves(row.proposed);
  before.forEach((leaf,i)=>{if(JSON.stringify(leaf.value)===JSON.stringify(after[i].value))return;const line=el('tr');for(const text of [label(leaf.path,row.kind),JSON.stringify(leaf.value),JSON.stringify(after[i].value)])line.append(el('td',text));body.append(line);});table.append(body);const scroll=el('div',undefined,'table-scroll');scroll.append(table);card.append(scroll);screen.append(card);
 }
 const actions=el('div',undefined,'review-actions');const approve=button('Genesis writer retired — use Canon',async()=>{
  const current=epoch,connection=approval;try{
   const result=await connection.submit(book.list());if(current!==epoch)return;
   book.clear();await load();if(current+1===epoch)say(result.message+' Files: '+result.files.join(', '));
  }catch(error){if(current===epoch){say(error.message+' If the connection was interrupted during approval, inspect the working-tree diff before retrying.');renderReview();}}
 });
 const gate=approval?.status(drafts)??{enabled:false,reason:'Approval requires a connected trusted server (local development).'};
 approve.disabled=true;approve.title=gate.reason;screen.append(el('p',gate.reason,'boundary'));
 actions.append(button('Discard all draft previews',()=>{book.clear();renderAll();say('Draft previews discarded. Canon was not changed.');}),approve);screen.append(actions);
 screen.append(el('p','GENESIS IS IMMUTABLE. Living changes are saved only in the Canon tab. Restart the server to adopt them; clients adopt on their next load.','subtle'));
}
/** Startup policy is inspectable, never changed behind an active listener. */
function mountConfiguration(screen,client,title){
 let dead=false,busy=false;
 const status=el('p'),values=el('pre');
 const refresh=button('Refresh startup configuration',async()=>{
  if(dead||busy)return;busy=true;refresh.disabled=true;status.textContent='Reading active API configuration…';
  try{const result=await client('/admin/configuration');if(dead)return;values.textContent=JSON.stringify(result,null,2);status.textContent='Active startup policy · read only. Restart with explicit server options to change it. Public canon is adopted at server startup, not hot-reloaded.';}
  catch(error){if(!dead){values.textContent='';status.textContent='Configuration unavailable: '+error.message+'. No values were invented.';}}
  finally{busy=false;if(!dead)refresh.disabled=false;}
 });
 status.setAttribute('aria-live','polite');screen.replaceChildren(el('h2',title),badge('READ-ONLY STARTUP POLICY'),status,values,refresh);refresh.click();
 return {dispose(){dead=true;screen.replaceChildren();}};
}
/** Defer renderer/runtime loading so a failed canonOrigin cannot break sign-in.
 * Each scene session pulls public canon from the signed-in API, not Pages genesis.
 */
async function openScene(screen){
 const current=epoch,client=api;
 sceneEditor={dispose(){}};
 screen.replaceChildren(el('h2','Scene editor'),el('p','Loading public canon from the configured API…'));
 try{
  const [module,result]=await Promise.all([import('./scene-editor.js'),client('/canon/definitions')]);
  if(current!==epoch||client!==api)return;
  const canon=module.sceneCanon(result.rows);
  screen.replaceChildren();
  const mounted=module.mountSceneEditor(screen,client,canon);
  sceneEditor={dispose(){mounted.dispose();canon.close();}};
 }catch(error){
  if(current!==epoch||client!==api)return;
  screen.replaceChildren(el('h2','Scene editor'),el('p','Scene editor unavailable: '+error.message+'. Check the API and canonOrigin configuration; no defaults were substituted.','boundary'),button('Retry scene editor',()=>openScene(screen)));
 }
}
function renderAll() {
 for(const tab of TABS){if(tab.id==='review')continue;const screen=screens.get(tab.id);if(!api&&tab.id!=='settings'){screen.replaceChildren(el('h2',tab.title));connectionHelp(screen);continue;}if(areaEditors.has(tab.id))continue;if(tab.id==='canon'){if(api&&!canonEditor){screen.replaceChildren();canonEditor=mountCanonEditor(screen,api);}continue;}if(tab.id==='scenes'){if(api&&!sceneEditor)openScene(screen);continue;}screen.replaceChildren(el('div',tab.group.toUpperCase(),'eyebrow'),el('h2',tab.title),el('p',tab.kind?'Edit living definitions with explicit revision-safe saves. Optional legacy rehearsals below never save.':tab.description,'lede'));
  if(['sessions','server'].includes(tab.id)){areaEditors.set(tab.id,mountConfiguration(screen,api,tab.title));continue;}
  if(tab.id==='accounts'){screen.append(badge('LIVE ACCOUNT OPERATIONS'),accountContents);continue;}
  if(tab.id==='desk'){
   screen.append(el('p','Use the Canon tab to edit generic living definitions. Older per-area forms remain preview-only. Genesis SQL and mirrors never change.','boundary'));
   const cards=el('div',undefined,'desk-grid');for(const [title,text] of [['01 / Read','Every canon load reads living definitions. Genesis seeds only the first load.'],['02 / Draft','Character and appearance dials make in-memory previews only. Nothing auto-applies.'],['03 / Review','Legacy drafts show old/new previews; use the Canon tab for revision-safe writes.'],['04 / Own','Living public canon is the truth. Private server data never becomes public canon.']]){const c=el('article',undefined,'canon-card');c.append(el('h3',title),el('p',text));cards.append(c);}screen.append(cards);
   if(snapshot){screen.append(el('h3','Canon & serving mirror'));const list=el('ul');for(const f of snapshot.files)list.append(el('li',f.name+' — '+(f.mirrorMatches?'mirror matches':'MIRROR MISMATCH — inspect the working tree')));screen.append(list);}continue;
  }
  if(tab.id==='names'){screen.append(badge('READ-ONLY POLICY'),el('p','Account usernames: 3–32 ASCII letters, digits or underscores, normalized to lowercase, unique within each population. Passwords: 8–1024 UTF-8 bytes. Character naming is validated by the server. Runtime rule editing is not available.'));continue;}
  if(tab.id==='settings'){screen.append(badge('WORKING NOW'),el('p','Use the persistent theme button in the top bar. Dark is the default; light uses warm paper and bronze. The preference stays in this browser; credentials and drafts do not.'));continue;}
  if(tab.id==='systems'){screen.append(badge('READ-ONLY INVENTORY'));const list=el('ul',undefined,'inventory');for(const name of snapshot?.systems??[])list.append(el('li',name.replace('.js','')));screen.append(list,el('p','Each system keeps its current authority. Individual policy editors are not wired yet.'));continue;}
  if(tab.kind){
   // Reuse the live editor rather than reintroducing a second write protocol.
   screen.append(button('Open living editor',()=>{screen.replaceChildren();areaEditors.set(tab.id,mountCanonEditor(screen,api,{scope:tab.kind,title:tab.title}));}));
   const preview=PREVIEW_KINDS.includes(tab.kind);screen.append(badge(preview?'DRAFT PREVIEW ONLY':'READ ONLY · NOT WIRED YET'));
   if(preview)screen.append(el('p','Real canon values below. Edit fields to rehearse a draft; these legacy forms never write. Use the Canon tab to create or edit rows.','boundary'));
   let rows=(snapshot?.rows??[]).filter(r=>r.kind===tab.kind||(tab.id==='factions'&&r.kind.startsWith('faction-'))||(tab.id==='talents'&&r.kind.startsWith('talent-')));
   if(!snapshot)screen.append(el('p','Canon has not loaded. Use Reload canon from disk; unavailable values are never replaced with defaults.','empty-state'));
   else if(!rows.length)screen.append(el('p','No authored rows in this area. Nothing has been invented to fill the shelf. Adding entries is not wired yet.','empty-state'));
   const shelf=el('div',undefined,'canon-shelf');if(['stats','hair'].includes(tab.id))shelf.classList.add('compact-shelf');for(const row of rows)shelf.append(rowCard(row,preview));screen.append(shelf);

  }else{screen.append(badge('NOT WIRED YET'),el('p','This room is on the map, not connected to a control. No settings are changed here.','empty-state'));
   const plans={
    names:[['Character names','Length limits; allowed characters; duplicate-name handling.'],['Account names','Separate account-name rules and normalization.']],
    sessions:[['Session lifetime','Credential lifetime, not a gameplay clock.'],['Session capacity','Maximum concurrent credentials.'],['Allowed browser origins','Explicit trusted origins; never a wildcard.']],
    server:[['Listener & network','Local bind address, port and transport.'],['Public canon','Repository-authored SQL; never private account data.'],['Private storage','Accounts, characters and opaque world saves.'],['Development access','Temporary founder seed; never enable on a shared deployment.']],
    saves:[['Inspect a save','Authority inventory and version; no invented game state.'],['Backup & restore','Explicit selection, preview and future confirmation.'],['World operations','No world is running in this interface preview.']],
    presentation:[['Start screen & creator','Screen labels, layout and character-creation presentation.'],['Scene & figure','Example-project visuals only; no renderer in this panel.'],['Background sound','Off for now. No sound control is wired here.']]
   }[tab.id]??[];
   // Startup policy and private-world tooling have no live editor contract.
   const grid=el('div',undefined,'desk-grid');for(const [title,text] of plans){const card=el('article',undefined,'canon-card');card.append(el('h3',title),el('p',text),el('p','Not wired yet — no action is available. No settings are changed.'));grid.append(card);}screen.append(grid);
   if(snapshot?.policy&&['sessions','server'].includes(tab.id)){const card=el('article',undefined,'canon-card');card.append(el('h3','Current local API configuration — read only'),el('pre',JSON.stringify(snapshot.policy,null,2)));screen.append(card);}
   const source={names:'server/characters.js • docs/play/characters.js',sessions:'server/http.js',server:'server/index.js • server/sql/ • canon/',saves:'src/systems/savegame.js • server/sqlite-ledger.js',presentation:'docs/play/ • Background sound stays off.'}[tab.id];if(source)screen.append(el('code',source));
  }
 }
 renderReview();select(active);
}
/** Reload replaces the entire snapshot; late responses after logout are ignored. */
async function load(){if(!api)return;const current=++epoch;reloadButton.disabled=true;state.textContent='Reading living canon…';book.clear();snapshot=null;renderAll();try{const data=await api('/admin/canon');if(current!==epoch)return;snapshot=data;state.textContent=data.rows.length+' living rows · immutable genesis';renderAll();say('Living canon loaded. The Canon tab saves revision-pinned JSON. Legacy drafts are previews only; the genesis writer is retired.');}catch{if(current===epoch){state.textContent='Canon unavailable';say('Canon read failed. No defaults were invented and no files were changed.');}}finally{if(current===epoch)reloadButton.disabled=false;}}
globalThis.canonWorkshop={open(client){api=client;approval=createApproval(client,()=>renderReview());clearInterval(heartbeat);heartbeat=null; // The genesis writer is retired; never poll it as a capability.
document.body.classList.add('logged-in');select('desk');load();tabs.get('desk').focus();},clear(){for(const editor of areaEditors.values())editor.dispose();areaEditors.clear();sceneEditor?.dispose();sceneEditor=null;canonEditor?.dispose();canonEditor=null;epoch++;clearInterval(heartbeat);heartbeat=null;approval=null;api=null;snapshot=null;book.clear();document.body.classList.remove('logged-in');reloadButton.disabled=false;renderAll();}};
renderAll();
