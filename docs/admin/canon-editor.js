/**
 * Generic kind/id/JSON editor. Reuses the panel's authenticated API closure.
 * Identity inputs lock on open; async responses cannot outlive logout/dispose.
 * @module admin-ui/canon-editor
 */
/** Keep each area's shelf scoped, including a first identity in an empty kind. */
export function editorKinds(kinds,scope=''){
 return [...new Set([...(scope?[scope]:[]),...kinds.filter(k=>!scope||k===scope||k.startsWith(scope.replace(/s$/,'')+'-'))])];
}
export function mountCanonEditor(root,api,{scope='',title='Canon'}={}){
 let dead=false,busy=false,current=null,records=[],baseline='',identityBaseline='',selectedKind='';
 const buttons=[];
 const el=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
 const notice=el('p');notice.setAttribute('aria-live','polite');
 const filter=el('select'),list=el('select'),kind=el('input'),id=el('input'),json=el('textarea'),badge=el('p');json.rows=18;json.style.width='100%';json.spellcheck=false;
 const field=(label,input)=>{const n=el('label',label);n.append(input);root.append(n);};
 const say=text=>{if(!dead)notice.textContent=text;};
 const button=(text,run)=>{const b=el('button',text);b.type='button';b.addEventListener('click',()=>{if(!busy&&!dead)run();});buttons.push(b);return b;};
 const option=(select,value,text)=>{const o=el('option',text);o.value=value;select.append(o);};
 const dirty=()=>json.value!==baseline||JSON.stringify([kind.value,id.value])!==identityBaseline;
 const leave=()=>!dirty()||globalThis.confirm('Discard unsaved JSON changes?');
 root.append(el('h2',title),el('p','Immutable genesis, living definitions. Saves affect fresh client loads and the next server startup, not running worlds. JSON validates structure; individual runtime consumers may impose additional rules. Back up canon/living.sqlite separately from private server/data and canon/scenes.sqlite.'));
 field('Browse kind',filter);field('Open row',list);root.append(badge);
 field('Kind (new rows only)',kind);field('ID (stable forever after creation)',id);field('Definition JSON object',json);
 function open(row){if(dead)return;current=row;kind.value=row?.kind??filter.value;id.value=row?.id??'';kind.disabled=id.disabled=!!row;json.value=JSON.stringify(row?.data??{},null,2);baseline=json.value;identityBaseline=JSON.stringify([kind.value,id.value]);badge.textContent=row?(row.genesis?'GENESIS · identity protected':'OWNER-CREATED · guarded deletion')+' · revision '+row.revision:'NEW · revision 0';remove.disabled=!row||row.genesis;}
 async function reload(){const result=await api('/admin/canon/definitions');if(dead)return;records=result.rows;const selected=filter.value;filter.replaceChildren();const choices=editorKinds(result.kinds,scope);for(const value of choices)option(filter,value,value);if(choices.includes(selected))filter.value=selected;showRows();}
 function showRows(){selectedKind=filter.value;list.replaceChildren();option(list,'','Choose a row');for(const row of records.filter(r=>r.kind===filter.value))option(list,row.id,row.id+' · r'+row.revision+(row.genesis?' · genesis':' · owner'));}
 filter.addEventListener('change',()=>{if(!leave()){filter.value=selectedKind;return;}showRows();open(null);});
 list.addEventListener('change',()=>{if(!leave()){list.value=current?.id??'';return;}open(records.find(r=>r.kind===filter.value&&r.id===list.value)??null);});
 async function action(work){if(busy||dead)return;busy=true;for(const node of [filter,list,kind,id,json,...buttons])node.disabled=true;try{await work();}catch(error){say(error.message+' Reopen a conflicted row before retrying; no automatic retries.');}finally{busy=false;if(!dead){for(const node of [filter,list,kind,id,json,...buttons])node.disabled=false;kind.disabled=id.disabled=!!current;remove.disabled=!current||current.genesis;}}}
 const save=button('Save canon',()=>action(async()=>{
  const data=JSON.parse(json.value);if(!data||typeof data!=='object'||Array.isArray(data))throw Error('Definition must be a JSON object');
  const row=await api('/admin/canon/definitions','POST',{kind:current?.kind??kind.value,id:current?.id??id.value,revision:current?.revision??0,data});if(dead)return;
  await reload();if(dead)return;filter.value=row.kind;showRows();list.value=row.id;open(row);say('Saved revision '+row.revision+'. Fresh loads read this definition; genesis SQL was not changed.');
 }));
 const remove=button('Delete owner-created row',()=>{
  if(!current||current.genesis||!globalThis.confirm('Delete '+current.kind+'/'+current.id+'? Existing saves may reference this identity. This cannot be undone.'))return;
  action(async()=>{await api('/admin/canon/definitions/'+encodeURIComponent(current.kind)+'/'+encodeURIComponent(current.id),'DELETE',{revision:current.revision,confirm:true});if(dead)return;await reload();open(null);say('Owner-created identity deleted. Genesis SQL was not changed.');});
 });
 root.append(button('New row',()=>{if(leave())open(null);}),save,remove,button('Reload living canon',()=>{if(leave())action(async()=>{await reload();open(null);say('Living canon reloaded.');});}),notice);
 open(null);action(async()=>{await reload();open(null);say(records.length+' living rows loaded. Choose a kind and row.');});
 return Object.freeze({dispose(){dead=true;root.replaceChildren();}});
}
