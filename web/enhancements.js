/* 3.8 control flows: keep the original view and native IPC transport. */
let settingsBaseRevision="",routingBaseRevision="";
let settingsDirty=false, routingDirty=false, routingDraft=null, lastStateSuccess=0, historyOffset=0, historyRequest=0, lastHistoryRefresh=0;
let taskDetails=[],taskDetailsRevision='',taskFetch=null,tasksClearing=false;
let historyController=null,historyLoading=false,historyClearing=false,historyExporting=false,historyTotal=0;
let settingsRevision=0,routingRevision=0,settingsSaving=false,routingSaving=false,lastRoutingSignature='';
let configRestoring=false,configExporting=false;
const taskLabels={reconciling:'等待核实',queued:'排队中',running:'执行中',retry_wait:'等待重试',succeeded:'成功',skipped:'已跳过',failed:'失败',cancelled:'已取消',interrupted:'已中断'};
const keyOf=a=>`${a.self_id}:${a.protocol_id}`;
const dateText=t=>t?new Date(t).toLocaleString('zh-CN',{hour12:false}):'尚无';
const api=async(path,body,signal)=>{
 const timeout=AbortSignal.timeout(20000),options={signal:signal?AbortSignal.any([signal,timeout]):timeout};
 if(body!==undefined)Object.assign(options,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 const res=await fetch(path,options);let j;
 try{j=await res.json()}catch(e){if(e.name==='AbortError'||e.name==='TimeoutError')throw e;throw Error(`服务响应格式异常（HTTP ${res.status}），请稍后重试`)}
 if(!res.ok||j?.error)throw Error(j?.error||`HTTP ${res.status}`);
 if(!j||typeof j!=='object')throw Error(`服务响应格式异常（HTTP ${res.status}）`);
 return j
};
function confirmAction(message,options={}){
 const dialog=$('actionConfirm');
 if(!dialog||typeof dialog.showModal!=='function')return Promise.resolve(window.confirm(String(message??'')));
 if(dialog.open)return Promise.resolve(false);
 const previous=document.activeElement,accept=$('actionConfirmAccept'),cancel=$('actionConfirmCancel');
 $('actionConfirmTitle').textContent=options.title||'确认操作';$('actionConfirmMessage').textContent=String(message??'');
 accept.textContent=options.confirmText||'确定';accept.classList.toggle('is-danger',!!options.danger);dialog.returnValue='';
 return new Promise(resolve=>{
  const finish=()=>{const accepted=dialog.returnValue==='confirm';resolve(accepted);requestAnimationFrame(()=>{if(previous?.isConnected&&!previous.disabled)previous.focus({preventScroll:true})})};
  dialog.addEventListener('close',finish,{once:true});
  try{dialog.showModal();cancel.focus({preventScroll:true})}catch(e){dialog.removeEventListener('close',finish);resolve(window.confirm(String(message??'')))}
 });
}
const download=(data,name)=>{const u=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json;charset=utf-8'}));const a=document.createElement('a');a.href=u;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(u),3000)};
function addUI(){
 $('btnSave').insertAdjacentHTML('beforebegin','<button id="reloadSettings" type="button" class="mini-btn">读取最新配置</button>');
 $('farmNav').insertAdjacentHTML('afterend','<div id="freshness" class="freshness"><span id="freshnessText" role="status">正在读取数据…</span><div class="freshness-actions" id="freshnessActions"></div></div>');
 $('freshnessActions').append($('countdown'),$('btnReload'));
 const mobileSettings=matchMedia('(max-width:640px)'),sections=[$('maintenanceSettings'),$('advancedSettings')];
 const placeRefresh=()=>{(mobileSettings.matches?document.querySelector('.head-controls'):$('freshnessActions')).append($('btnReload'))};
 placeRefresh();mobileSettings.addEventListener('change',placeRefresh);
 sections.forEach(section=>{section.open=!mobileSettings.matches;section.querySelector('summary').addEventListener('click',()=>section.dataset.chosen='true')});
 mobileSettings.addEventListener('change',()=>sections.forEach(section=>{if(!section.dataset.chosen)section.open=!mobileSettings.matches}));
 $('cfg').addEventListener('invalid',event=>{const section=event.target.closest('.settings-section');if(section)section.open=true},true);
 const updateInsets=()=>{document.documentElement.style.setProperty('--farm-nav-height',mobileSettings.matches?$('farmNav').getBoundingClientRect().height+'px':'0px');document.documentElement.style.setProperty('--settings-save-height',$('saveRow').getBoundingClientRect().height+'px');document.documentElement.style.setProperty('--level-save-height',($('savebar')?.getBoundingClientRect().height||0)+'px')};
 const insets=new ResizeObserver(updateInsets);insets.observe($('farmNav'));insets.observe($('saveRow'));if($('savebar'))insets.observe($('savebar'));updateInsets();
 $('panelList').addEventListener('keydown',event=>{if(event.key!=='Escape')return;const details=event.target.closest('.panel-more[open]');if(details){event.preventDefault();details.open=false;details.querySelector('summary').focus()}});
 const controls=document.querySelector('.account-controls');controls.insertAdjacentHTML('beforeend','<label class="details-switch"><input id="advancedAccounts" type="checkbox">高级列</label><label class="sr-only" for="groupFilter">筛选分组</label><select id="groupFilter" class="sort-select"><option value="">全部分组</option></select>');
  document.querySelector('.account-heading .head-right').append(controls.querySelector('.checkall'));
 // Move existing controls so IDs, saved preferences and handlers stay intact.
 const filters=document.createElement('div');filters.id='accountFilters';filters.className='account-filters';filters.setAttribute('role','group');filters.setAttribute('aria-label','更多账号筛选');filters.dataset.open='false';
 const sortLabel=controls.querySelector('label[for="accSort"]');sortLabel.className='filter-label';sortLabel.textContent='排序';
 const groupLabel=controls.querySelector('label[for="groupFilter"]');groupLabel.className='filter-label';groupLabel.textContent='分组';
 for(const [label,input] of [[sortLabel,$('accSort')],[groupLabel,$('groupFilter')]]){
   const field=document.createElement('div');field.className='account-filter-field';field.append(label,input);filters.append(field);
  }
  filters.append(controls.querySelector('.details-switch'));
 controls.insertAdjacentHTML('beforeend','<button type="button" class="mini-btn filter-toggle" id="accountFilterToggle" aria-expanded="false" aria-controls="accountFilters"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h16M7 12h10M10 17h4"/></svg><span id="accountFilterLabel">筛选</span></button>');
 controls.append(filters);
 document.querySelector('.account-toolbar').insertAdjacentHTML('afterend','<div class="target-toolbar"><label for="pushTarget">推送目标</label><select id="pushTarget"><option value="route">按账号 / 分组路由</option></select><span id="targetHint" class="faint"></span><button id="btnQueueAll" class="btn primary" type="button">推送在线账号</button></div>');
 $('panel-accounts').insertAdjacentHTML('beforeend',`<details class="card routing-card" id="routingDetails"><summary>账号分组与自动推送 <span class="faint">设置分组、路由和单账号暂停</span></summary><div class="routing-inner"><p class="faint">目标优先级：本次手动指定 → 账号单独目标 → 分组目标 → 默认面板。暂停仅影响自动任务，手动推送仍可执行。</p><div class="route-new"><label for="newGroupName">新分组</label><input id="newGroupName" maxlength="40" placeholder="例如：日常账号"><button id="addGroup" class="mini-btn" type="button">添加分组</button></div><div id="groupRoutes"></div><div id="accountPolicies" class="policy-scroll"></div><div class="route-save"><span id="routingStatus" role="status"></span><button id="reloadRouting" class="mini-btn" type="button">读取最新路由</button><button id="saveRouting" class="btn primary" type="button" disabled>保存分组与路由</button></div></div></details>`);
 const activity=$('panel-activity');activity.querySelector('.card').id='legacyHistory';activity.insertAdjacentHTML('afterbegin',`<div class="card" id="taskCenter"><div class="card-head"><h2>任务中心 <span class="badge" id="taskCount">0</span></h2><div class="head-right"><button class="mini-btn" id="retryFailed" type="button">仅重试失败项</button><button class="mini-btn danger" id="clearTasks" type="button" disabled>清理已结束日志</button></div></div><div class="task-toolbar"><label for="taskFilter">显示</label><select id="taskFilter"><option value="active">待执行 / 执行中</option><option value="failed">失败 / 中断</option><option value="all">全部任务</option></select><span id="taskSummary" class="faint"></span></div><details class="task-guide"><summary>任务处理与保留规则</summary><p>可取消排队或等待重试的任务；已开始的远端操作不能撤销。重启后农场未完成任务标记为中断；等级补挂继续查询结果，不重复提交。农场与等级各保留最多 1,000 项。</p></details><div id="taskList" class="task-list"></div></div><div class="card" id="historyCenter"><div class="card-head"><h2>历史记录</h2><div class="head-right"><button class="mini-btn" id="historyRetry" type="button" hidden>重新查询</button><button class="mini-btn" id="exportHistory" type="button">脱敏导出</button><button class="mini-btn danger" id="clearHistory" type="button">清空历史</button></div></div><form id="historyQuery" class="history-query"><label>账号<input id="histAccount" inputmode="numeric" placeholder="QQ 号"></label><label>面板<select id="histPanel"><option value="">全部面板</option></select></label><label>结果<select id="histOutcome"><option value="">全部结果与事件</option><option value="success">成功</option><option value="failed">失败</option><option value="skipped">跳过</option></select></label><label>开始日期<input type="date" id="histFrom"></label><label>结束日期<input type="date" id="histTo"></label><button class="btn" type="submit">查询</button></form><div id="historyStatus" class="faint hint" role="status">保留 90 天、最多 10,000 条，先达到的上限生效。旧版本已丢弃的记录无法恢复。</div><div id="historyResults" class="history-results"></div><div class="history-pager"><button id="histPrev" class="mini-btn" type="button">上一页</button><span id="histPage"></span><button id="histNext" class="mini-btn" type="button">下一页</button></div></div>`);
 document.querySelector('#panel-panels .card-head .head-right').insertAdjacentHTML('afterbegin','<button class="mini-btn" id="setupStart" type="button">接入向导</button>');
 document.body.insertAdjacentHTML('beforeend',`<dialog id="setupWizard" class="setup-wizard" aria-labelledby="wizardTitle"><form id="wizardForm"><div class="wizard-heading"><h2 id="wizardTitle">面板接入向导</h2><button type="button" id="wizardClose" class="mini-btn" aria-label="关闭接入向导">关闭</button></div><ol class="wizard-steps"><li>面板</li><li>凭据</li><li>检测</li><li>确认保存</li></ol><section data-step="0"><label>面板名称<input id="wLabel" maxlength="80" autocomplete="off" placeholder="我的农场"></label><label>面板地址<input id="wURL" type="url" placeholder="https://farm.example.com" autocomplete="off"></label><label>认证方式<select id="wMode"><option value="token">我的 Token</option><option value="admin">密码登录</option><option value="code">旧版 qq-farm-bot · 访问 Code</option></select></label></section><section data-step="1"><label id="wUserRow">管理员用户名<input id="wUser" autocomplete="off"></label><label id="wSecretLabel"><span id="wSecretTitle">我的 Token</span><input id="wSecret" type="password" autocomplete="new-password"></label><p class="faint">只发送到你填写的面板进行认证；保存后不在网页状态中返回凭据。</p></section><section data-step="2"><p>检测连接并读取面板账号，确认凭据可用后继续。</p><button type="button" class="btn" id="wizardProbe">检测并读取账号</button><p id="wizardProbeResult" role="status"></p></section><section data-step="3"><div id="wizardReview"></div><p class="faint">保存配置不会自动推送账号，可返回账号页确认目标后再推送。</p></section><p class="wizard-error" id="wizardError" role="alert"></p><div class="wizard-footer"><button class="btn" type="button" id="wizardBack">上一步</button><button class="btn primary" type="submit" id="wizardNext">下一步</button></div></form></dialog>`);
  document.body.insertAdjacentHTML('beforeend',`<dialog id="actionConfirm" class="action-confirm" aria-labelledby="actionConfirmTitle" aria-describedby="actionConfirmMessage"><div class="action-confirm-shell"><div class="action-confirm-head"><span class="action-confirm-icon" aria-hidden="true">!</span><div><p class="action-confirm-kicker">操作确认</p><h2 id="actionConfirmTitle">确认操作</h2></div></div><div class="action-confirm-message" id="actionConfirmMessage"></div><div class="action-confirm-footer"><button type="button" class="mini-btn action-confirm-cancel" id="actionConfirmCancel">取消</button><button type="button" class="btn primary action-confirm-accept" id="actionConfirmAccept">确定</button></div></div></dialog>`);
  const actionConfirm=$('actionConfirm');$('actionConfirmCancel').onclick=()=>actionConfirm.close('cancel');$('actionConfirmAccept').onclick=()=>actionConfirm.close('confirm');actionConfirm.addEventListener('cancel',e=>{e.preventDefault();actionConfirm.close('cancel')});actionConfirm.addEventListener('click',e=>{if(e.target===actionConfirm)actionConfirm.close('cancel')});
}
function markFreshness(ok,s,error=''){
 const box=$('freshness'),text=$('freshnessText');if(ok){lastStateSuccess=Date.now();box.classList.toggle('stale',!!s?.sources?.accountsStale);text.textContent=s?.sources?.accountsStale?`账号数据未更新：${s.sources.accountsError||'正在等待框架'}；展示最近缓存。最近成功读取账号 ${dateText(s.sources.accountsAt)}`:`更新于 ${new Date(lastStateSuccess).toLocaleTimeString('zh-CN',{hour12:false})}`;text.title=dateText(lastStateSuccess);}else{box.classList.add('stale');text.textContent=`刷新失败：${error}。当前显示缓存；最近成功刷新 ${dateText(lastStateSuccess)}，${SECONDS} 秒后重试。`;set('farmState',e=>e.textContent='状态未更新');}
}
function setSelectOptions(id,html,force=false){const el=$(id);if(!el||(!force&&document.activeElement===el))return;const val=el.value;if(el.dataset.options===html)return;el.innerHTML=html;el.dataset.options=html;if([...el.options].some(o=>o.value===val))el.value=val;}
function panelOptions(s){return(s.config?.panels||[]).map(p=>`<option value="${esc(p.baseUrl)}">${esc(p.label)}</option>`).join('')}
function syncAccountInputs(s){
 const groups=s.routing?.groups||{},current=$('groupFilter').value;
 setSelectOptions('groupFilter','<option value="">全部分组</option>'+Object.keys(groups).sort().map(g=>`<option>${esc(g)}</option>`).join(''),!!current&&!Object.hasOwn(groups,current));
 // Preserve selections across filters, but never retain unavailable instances.
 const valid=new Set((s.accounts||[]).filter(a=>a.online).map(keyOf));
 for(const id of selected)if(!valid.has(id))selected.delete(id);
}
function renderEnhancements(s){
 const panels=s.config?.panels||[];
 $('btnQueueAll').textContent=$('groupFilter').value?'推送此分组':'推送在线账号';
 setSelectOptions('pushTarget','<option value="route">按账号 / 分组路由</option><option value="all">推送到全部面板</option>'+panelOptions(s));setSelectOptions('histPanel','<option value="">全部面板</option>'+panelOptions(s));
 $('targetHint').textContent=`默认面板：${panels[s.config?.activePanel||0]?.label||'尚未配置'}`;
 document.querySelector('.stat[data-stat="activity"]').title=s.stats?.definition||'查看今日推送记录';syncFilterSummary();
 renderTaskSummary(s);if(document.body.dataset.tab==='activity'){if(Array.isArray(s.tasks))renderTasks(s);else refreshTasks()};if(!routingDirty)renderRouting(s);
 if(document.body.dataset.tab==='activity'&&!historyLoading&&!historyClearing&&Date.now()-lastHistoryRefresh>10000)refreshHistory();
 syncDisabledSettings();
}
function onTabChanged(name){if(!STATE)return;if(name==='panels'){renderPanels(STATE);renderDiagnosis(STATE)}if(name==='activity'){if(Array.isArray(STATE.tasks))renderTasks(STATE);else refreshTasks();refreshHistory()}}
function targetsFor(a,override){const ps=STATE.config.panels||[];if(override==='all')return ps.map(p=>p.baseUrl);if(override&&override!=='route')return[override];const r=STATE.routing||{},p=r.accounts?.[keyOf(a)]||{};return p.targets?.length?p.targets:r.groups?.[p.group]?.length?r.groups[p.group]:[ps[STATE.config.activePanel||0]?.baseUrl].filter(Boolean)}
async function queuePush(ids,override=$('pushTarget')?.value||'route'){
 const accounts=(STATE?.accounts||[]).filter(a=>a.online&&ids.includes(keyOf(a)));if(!accounts.length)return toast('没有可推送的在线账号',false);
 const names=new Map((STATE.config.panels||[]).map(p=>[p.baseUrl,p.label]));const routes=accounts.map(a=>({a,targets:targetsFor(a,override)}));if(routes.some(r=>!r.targets.length))return toast('请先添加目标面板',false);
 const n=routes.reduce((n,r)=>n+r.targets.length,0);const preview=routes.slice(0,8).map(({a,targets})=>`${a.nickname||a.self_id} → ${targets.map(t=>names.get(t)||'已移除面板').join('、')}`).join('\n');
 if(!await confirmAction(`确认推送 ${accounts.length} 个账号实例、共 ${n} 项任务？\n${preview}${routes.length>8?'\n…其余账号按所选路由执行':''}\nCode 更新或补启动可能重启农场会话。已发出的远端操作无法撤销。`,{title:'推送任务确认',confirmText:'确认推送'}))return;
 const urls=override==='route'?[]:override==='all'?[...names.keys()]:[override];try{const j=await api('api/tasks',{ids:accounts.map(keyOf),panel_urls:urls});toast(`已提交 ${j.ids.length} 项任务，可在任务中心查看`);if(STATE){STATE.tasks=j.tasks;renderTasks(STATE)};await load()}catch(e){toast(e.message,false)}
}
window.confirmAction=confirmAction;
function taskRevision(s){return JSON.stringify(s?.task_summary||null)}
async function refreshTasks(force=false){
 if(tasksClearing)return
 if(taskFetch)return taskFetch
 const revision=taskRevision(STATE);if(!force&&taskDetailsRevision===revision){renderTasks(STATE);return}
 $('taskList').setAttribute('aria-busy','true');$('retryFailed').disabled=true
 taskFetch=(async()=>{try{const j=await api('api/tasks');taskDetails=Array.isArray(j.tasks)?j.tasks:[];taskDetailsRevision=revision;if(document.body.dataset.tab==='activity'){renderTasks(STATE);if(revision!==taskRevision(STATE))taskDetailsRevision=''}}catch(e){$('taskList').innerHTML='<div class="empty">任务加载失败：'+esc(e.message)+' <button class="mini-btn" id="taskLoadRetry">重新加载任务</button></div>';set('taskLoadRetry',b=>b.onclick=()=>refreshTasks(true));taskDetailsRevision='';$('retryFailed').disabled=true}finally{$('taskList').removeAttribute('aria-busy');taskFetch=null}})();return taskFetch
}
function renderTaskSummary(s){
 const tasks=Array.isArray(s.tasks)?s.tasks:taskDetails,active=tasks.filter(t=>['queued','running','retry_wait','reconciling'].includes(t.status)),failed=tasks.filter(t=>['failed','interrupted'].includes(t.status));
 const summary=s.task_summary||{active:active.length,failed:failed.length,total:tasks.length};
 $('taskCount').textContent=summary.active;
 setHTML('tabCntActivity',summary.active?`${esc(String(summary.active))}<span class="pending-label"> 待处理</span>`:esc(String(summary.total)));
 $('taskSummary').textContent=summary.active+' 进行中 · '+summary.failed+' 失败或中断 · '+summary.total+' 项';$('clearTasks').disabled=tasksClearing||!(summary.clearable??tasks.filter(t=>['succeeded','skipped','failed','cancelled','interrupted'].includes(t.status)).length);$('retryFailed').disabled=tasksClearing||!tasks.some(t=>t.kind!=='levelup'&&['failed','interrupted'].includes(t.status))||(!Array.isArray(s.tasks)&&taskDetailsRevision!==taskRevision(s));
 const retryHTML=summary.active?'<button class="mini-btn" id="openTasks">'+summary.active+' 项任务正在处理 · 打开任务中心</button>':'';setHTML('retryHint',retryHTML);set('openTasks',b=>b.onclick=()=>showTab('activity'));
 return{tasks,active,failed}
}
function taskFailureHelp(t){
 if(t.kind==='levelup')return null;
 if(t.status==='interrupted')return{hint:'执行结果尚未确认。请先核实面板中的账号状态，再决定是否重试。',action:'view',label:'查看目标面板'}
 if(t.status!=='failed')return null
 const p=(STATE?.panels||[]).find(p=>p.baseUrl===t.panel_url),text=String(t.error||'').toLowerCase();
 if(p?.failureKind==='auth'||p?.authBlocked||/凭据|认证|密码|401|403/.test(text))return{hint:'认证未通过，请更新面板凭据后再重试。',action:'edit',label:'更新凭据'}
 if(/离线|offline/.test(text))return{hint:'账号可能已离线，请先检查萌卡中的登录状态。',action:'accounts',label:'查看账号'}
 if(p?.failureKind==='timeout'||/timeout|超时|连接|dial tcp/.test(text))return{hint:'面板未及时响应，请先重新检测连接。',action:'test',label:'重新检测'}
 return{hint:'请查看错误详情，并核实目标面板状态后再重试。',action:'view',label:'查看目标面板'}
}
function renderTasks(s){
 const {tasks,active,failed}=renderTaskSummary(s);
 const f=$('taskFilter').value,list=tasks.filter(t=>f==='all'||(f==='active'?['queued','running','retry_wait','reconciling']:['failed','interrupted']).includes(t.status));
 const html=list.length?list.slice(0,200).map(t=>`<article class="task-item" data-status="${esc(t.status)}"><div class="task-top"><strong>${esc(t.nickname||String(t.self_id))} <span class="faint">${esc(String(t.self_id))} #${t.protocol_id}</span></strong><span class="pill ${t.status==='failed'||t.status==='interrupted'?'r':t.status==='succeeded'?'g':'n'}">${taskLabels[t.status]||esc(t.status)}</span></div><div>→ ${esc(t.panel)} <span class="faint">${t.kind==='levelup'?'私聊补挂':t.source==='automatic'?'自动':'手动'} · 尝试 ${t.attempt}/${t.max_attempts}</span></div><div class="task-stage"><progress max="2" value="${t.status==='running'?1:['succeeded','skipped'].includes(t.status)?2:0}" aria-label="${esc(t.stage)}"></progress><span>${esc(t.stage)}</span></div>${t.next_at?`<div class="faint">${t.kind==='levelup'?'下次核实':'重试时间'} ${dateText(t.next_at)}</div>`:''}${t.error?`<div class="task-error">${esc(t.error)}</div>`:''}${taskFailureHelp(t)?`<div class="task-help"><span>${esc(taskFailureHelp(t).hint)}</span><button class="mini-btn" data-task-help="${esc(t.id)}">${esc(taskFailureHelp(t).label)}</button></div>`:''}${t.kind==='levelup'?`<div class="faint">耗时 ${Math.max(0,Math.round((t.duration_ms||0)/1000))} 秒</div><ul>${(t.results||[]).map(r=>`<li>${esc(r.task)} · ${r.status==='confirmed'?'已确认':esc(r.error||r.status)}</li>`).join('')}</ul>${t.status==='reconciling'?`<button class="mini-btn" data-level-check="${esc(t.id)}">核实结果</button><button class="mini-btn" data-level-resolve="${esc(t.id)}">已人工核实</button>`:''}`:''}<div class="task-actions"><time class="faint">${dateText(t.updated_at)}</time>${['queued','retry_wait'].includes(t.status)?`<button class="mini-btn" data-cancel-task="${esc(t.id)}">取消待执行</button>`:''}${t.kind!=='levelup'&&['failed','interrupted'].includes(t.status)?`<button class="mini-btn" data-retry-task="${esc(t.id)}">重试此项</button>`:''}</div></article>`).join(''):`<div class="empty task-empty"><span class="empty-symbol" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="3" width="14" height="18" rx="3"/><path d="M9 8h6M9 12h6M9 16h3"/></svg></span><strong>${tasks.length?'当前筛选没有任务':'暂无任务记录'}</strong><p class="empty-help">${tasks.length?'可切换到全部任务查看已结束的记录。':'推送账号或执行等级补挂后，进度会显示在这里。'}</p>${tasks.length&&f!=='all'?'<button class="mini-btn" type="button" data-task-show-all>查看全部任务</button>':''}</div>`;
 setHTML('taskList',html);
 const showAll=$('taskList').querySelector('[data-task-show-all]');if(showAll)showAll.onclick=()=>{$('taskFilter').value='all';renderTasks(STATE);$('taskFilter').focus({preventScroll:true})};
}
function routingMark(){routingRevision++;routingDirty=true;$('routingStatus').textContent='有未保存的分组或路由更改';$('saveRouting').disabled=routingSaving}
function selectedValues(el){return[...el.selectedOptions].map(o=>o.value)}
function renderRouting(s,force=false){
 if(routingDirty&&!force)return;
 if(!force&&!$('routingDetails').open)return;
 const signature=JSON.stringify([s.routing||{},(s.accounts||[]).map(a=>[a.self_id,a.protocol_id,a.nickname]),(s.config?.panels||[]).map(p=>[p.baseUrl,p.label])]);
 if(!force&&signature===lastRoutingSignature){$('routingStatus').textContent='';$('saveRouting').disabled=true;return}
 lastRoutingSignature=signature;
 if(!routingDirty)routingBaseRevision=s.routing_revision||routingBaseRevision;
 routingDraft=JSON.parse(JSON.stringify(s.routing||{accounts:{},groups:{}}));routingDraft.accounts||={};routingDraft.groups||={};const opts=panelOptions(s);
 $('groupRoutes').innerHTML=Object.entries(routingDraft.groups).map(([g,targets])=>`<div class="group-route"><strong>${esc(g)}</strong><label>分组目标<select multiple size="2" data-group-target="${esc(g)}">${opts}</select></label><button class="mini-btn danger" data-delete-group="${esc(g)}">删除分组</button></div>`).join('')||'<p class="faint">暂无分组，未指定路由时使用默认面板。</p>';
 $('groupRoutes').querySelectorAll('[data-group-target]').forEach(el=>{for(const o of el.options)o.selected=routingDraft.groups[el.dataset.groupTarget].includes(o.value)});
 const groups=Object.keys(routingDraft.groups).sort();$('accountPolicies').innerHTML=(s.accounts||[]).map(a=>{const key=keyOf(a),p=routingDraft.accounts[key]||{};return`<div class="policy-row" data-policy-key="${key}"><div><strong>${esc(a.nickname||String(a.self_id))}</strong><div class="faint">${a.self_id} · 协议 ${a.protocol_id}</div></div><label>所属分组<select data-policy-group><option value="">未分组</option>${groups.map(g=>`<option ${p.group===g?'selected':''}>${esc(g)}</option>`).join('')}</select></label><label>单独目标（可多选）<select multiple size="2" data-policy-targets>${opts}</select><small>不选则继承分组 / 默认面板</small></label><label class="pause-label"><input type="checkbox" data-policy-paused ${p.paused?'checked':''}>暂停自动推送</label></div>`}).join('')||'<p class="faint">等待框架中的 Android 或 Linux QQ 账号。</p>';
 $('accountPolicies').querySelectorAll('[data-policy-key]').forEach(row=>{const p=routingDraft.accounts[row.dataset.policyKey]||{};for(const opt of row.querySelector('[data-policy-targets]').options)opt.selected=(p.targets||[]).includes(opt.value)});$('routingStatus').textContent='';$('saveRouting').disabled=true;
}
function historyParams(){const q=new URLSearchParams({limit:'50',offset:String(historyOffset)});for(const [id,key]of [['histAccount','account'],['histPanel','panel'],['histOutcome','outcome'],['histFrom','from'],['histTo','to']])if($(id).value)q.set(key,$(id).value);return q}
function validateHistoryRange(report=false){
 const from=$('histFrom').value,to=$('histTo');
 to.setCustomValidity(from&&to.value&&from>to.value?'结束日期不能早于开始日期':'');
 const valid=$('historyQuery').checkValidity();
 if(!valid){$('historyStatus').textContent='请检查查询条件；结束日期不能早于开始日期。当前结果已保留。';if(report)$('historyQuery').reportValidity()}
 return valid
}
function syncHistoryControls(){
 const busy=historyLoading||historyClearing;
 $('historyQuery').querySelector('[type="submit"]').disabled=busy;
 $('histPrev').disabled=busy||historyOffset===0;
 $('histNext').disabled=busy||historyOffset+50>=historyTotal;
 $('clearHistory').disabled=historyClearing;
 $('exportHistory').disabled=historyExporting||historyClearing;
 $('historyRetry').disabled=busy;
 $('historyResults').setAttribute('aria-busy',String(busy));
}
async function refreshHistory(){
 if(!validateHistoryRange())return;
 historyController?.abort();
 const controller=new AbortController(),seq=++historyRequest;historyController=controller;
 historyLoading=true;lastHistoryRefresh=Date.now();syncHistoryControls();
 $('historyRetry').hidden=true;$('historyStatus').textContent='正在查询历史记录，当前结果暂时保留…';
 try{
  const j=await api('api/history?'+historyParams(),undefined,controller.signal);
  if(seq!==historyRequest)return;
  historyTotal=j.total;historyOffset=j.offset;
  if(j.total>0&&j.offset>=j.total){historyOffset=Math.floor((j.total-1)/50)*50;return refreshHistory()}
  $('histPage').textContent=`${j.total?j.offset+1:0}–${Math.min(j.offset+j.items.length,j.total)} / ${j.total}`;
  $('historyStatus').textContent='保留 90 天、最多 10,000 条；清空历史不影响今日累计。';
  setHTML('historyResults',j.items.length?j.items.map(h=>`<article class="history-item"><time class="faint">${dateText(h.time)}</time><div><span class="pill ${h.outcome==='failed'?'r':h.outcome==='success'?'g':'n'}">${{success:'成功',failed:'失败',skipped:'跳过'}[h.outcome]||'事件'}</span> ${esc(h.message||'事件记录')}</div>${h.detail?`<div class="faint">${esc(h.detail)}</div>`:''}</article>`).join(''):'<div class="empty">此条件下没有记录</div>');
 }catch(e){
  if(seq===historyRequest&&!controller.signal.aborted){$('historyStatus').textContent='历史加载失败：'+e.message+'；保留上次查询结果，可点击“重新查询”。';$('historyRetry').hidden=false}
 }finally{if(seq===historyRequest){historyLoading=false;historyController=null;syncHistoryControls()}}
}
function syncConfigActions(){
 const busy=settingsSaving||configRestoring;
 for(const id of ['btnSave','btnCfgImport','btnCfgRollback','cfgBackupSelect','reloadSettings'])$(id).disabled=busy;
 $('btnCfgExport').disabled=busy||configExporting;
 $('settingsSaveStatus').textContent=configRestoring?'正在读取配置…':settingsSaving?'正在保存…':settingsDirty?'有未保存的修改':'已同步配置';
 $('saveRow').classList.toggle('dirty-on',settingsDirty);
}
function syncDisabledSettings(){
 const enabled=$('f_enabled').checked;
 $('cfg').querySelectorAll('input,select').forEach(el=>el.disabled=configRestoring);
 for(const id of ['f_pushOnLogin','f_refreshMinutes','f_autoRepair','f_staleHours'])$(id).disabled=configRestoring||!enabled;
 $('f_repairMinutes').disabled=configRestoring||!enabled||!$('f_autoRepair').checked;
 syncConfigActions();
}
async function readLatestSettings(routing=false){
 if(settingsSaving||routingSaving||configRestoring)return;
 const dirty=routing?routingDirty:settingsDirty;
 if(dirty&&!await confirmAction('读取最新设置将放弃此处尚未保存的修改。',{title:routing?'读取最新路由':'读取最新配置',confirmText:'放弃草稿并读取'}))return;
 if(settingsSaving||routingSaving||configRestoring)return;
 configRestoring=true;syncDisabledSettings();$('routingDetails').inert=true;
 try{
  if(LOAD_PROMISE)await LOAD_PROMISE;
  const latest=await api('api/state?h=60');
  if(routing){routingDirty=false;routingRevision++;lastRoutingSignature='';renderRouting(latest,true);}
  else{settingsDirty=false;settingsRevision++;settingsBaseRevision=latest.config_revision||'';$('saveRow').classList.remove('dirty-on');}
  render(latest);toast('已读取最新设置');
 }catch(error){toast(error.message,false)}
 finally{configRestoring=false;$('routingDetails').inert=false;syncDisabledSettings()}
}
function configDraftNotice(){return settingsDirty?'当前页面还有未保存的设置，确认后这些修改将被替换。\n':''}
function beginConfigRestore(button,label){
 configRestoring=true;const original=button.innerHTML;
 button.textContent=label;button.setAttribute('aria-busy','true');$('cfg').setAttribute('aria-busy','true');syncDisabledSettings();
 return ()=>{configRestoring=false;button.innerHTML=original;button.removeAttribute('aria-busy');$('cfg').removeAttribute('aria-busy');syncDisabledSettings()};
}
async function restoreConfig(path,body){
 // Drain an older snapshot before applying replacement settings. New reads pause until completion.
 if(LOAD_PROMISE)await LOAD_PROMISE;
 const j=await api(path,body);
 if(!j.state?.config)throw Error('配置已提交，但未获取到更新后的状态，请刷新确认');
 settingsDirty=false;settingsRevision++;$('saveRow').classList.remove('dirty-on');
 render(j.state);return j;
}

// Diagnostics preserve the panel identity for each repair item.
renderDiagnosis=function(s){const list=$('diagList'),issues=[];for(const [i,p]of(s.panels||[]).entries()){
 if(p.checking)continue;
 if(!p.ok){issues.push({label:`${p.label}：${p.failureHint||(p.authBlocked||p.hasAuth===false?'认证失败，请更新凭据':p.error||'连接失败')}`,act:p.failureKind==='auth'||p.authBlocked||p.hasAuth===false?'edit':'test',panel:i});continue}
 for(const a of s.accounts||[]){if(!a.online)continue;const policy=s.routing?.accounts?.[keyOf(a)]||{};const targets=targetsFor(a,'route');if(!targets.includes(p.baseUrl))continue;const hit=panelAccount(p,a.self_id);const stale=a.code_age_ms!=null&&a.code_age_ms>(s.config.staleHours||48)*3600000;if(!hit||hit.running===false||stale)issues.push({label:`${a.nickname||a.self_id} → ${p.label}：${!hit?'尚未接入':hit.running===false?'账号已停止':'Code 待更新'}${policy.paused?'（自动推送已暂停）':''}`,key:keyOf(a),base:p.baseUrl})}
 };$('diagCount').textContent=issues.length?`${issues.length} 项`:'';$('diagCount').style.display=issues.length?'':'none';$('btnDiagAll').style.display=issues.some(i=>i.key)?'':'none';list.innerHTML=issues.length?issues.map((i,n)=>`<div class="diagnosis-item"><span>${esc(i.label)}</span><button class="mini-btn" data-diagnosis="${n}">${i.act==='edit'?'更新凭据':i.act==='test'?'重新检测':'修复此项'}</button></div>`).join(''):'<div class="faint hint">当前路由没有待处理问题。</div>';
 list.querySelectorAll('[data-diagnosis]').forEach(b=>b.onclick=()=>{const i=issues[Number(b.dataset.diagnosis)];if(i.act)panelAction(i.act,i.panel);else queuePush([i.key],i.base)});$('btnDiagAll').onclick=async()=>{const repairs=issues.filter(i=>i.key);if(!repairs.length)return;if(!await confirmAction(`按当前路由修复 ${repairs.length} 项账号与面板对应关系？可能重启农场会话。`,{title:'批量修复确认',confirmText:'确认修复'}))return;try{for(const i of repairs)await api('api/tasks',{ids:[i.key],panel_urls:[i.base]});toast('修复任务已排队');load()}catch(e){toast(e.message,false)}};
};

let wizardStep=0,wizardChecked=null,wizardRevision=0,wizardProbeController=null,wizardSaving=false;
function wizardCandidate(){const mode=$('wMode').value,p={label:$('wLabel').value.trim(),baseUrl:$('wURL').value.trim().replace(/\/+$/,''),authMode:mode};if(mode==='token')p.token=$('wSecret').value.trim();else if(mode==='admin'){p.username=$('wUser').value.trim();p.password=$('wSecret').value.trim()}else p.accessCode=$('wSecret').value.trim();return p}
function syncWizardButtons(){
 $('wizardBack').disabled=wizardSaving||wizardStep===0;
 $('wizardClose').disabled=wizardSaving;
 $('wizardNext').disabled=wizardSaving||(wizardStep===2&&!wizardChecked);
 $('wizardNext').textContent=wizardSaving?'保存中…':wizardStep===3?'保存面板':'下一步';
 $('wizardNext').setAttribute('aria-busy',String(wizardSaving));
 $('wizardProbe').disabled=!!wizardProbeController;
 $('wizardProbe').setAttribute('aria-busy',String(!!wizardProbeController));
}
function invalidateWizardProbe(){
 wizardRevision++;wizardChecked=null;wizardProbeController?.abort();wizardProbeController=null;
 $('wizardProbeResult').textContent='';syncWizardButtons();
}
function wizardShow(){
 for(const sec of $('setupWizard').querySelectorAll('[data-step]'))sec.hidden=Number(sec.dataset.step)!==wizardStep;
 [...$('setupWizard').querySelectorAll('.wizard-steps li')].forEach((li,i)=>{li.classList.toggle('current',i===wizardStep);if(i===wizardStep)li.setAttribute('aria-current','step');else li.removeAttribute('aria-current')});
 $('wizardError').textContent='';$('wUserRow').hidden=$('wMode').value!=='admin';
 $('wSecretTitle').textContent={token:'我的 Token',admin:'管理员密码',code:'访问 Code'}[$('wMode').value];syncWizardButtons();
 if($('setupWizard').open){const focus=[...$('setupWizard').querySelectorAll(`[data-step="${wizardStep}"] input,[data-step="${wizardStep}"] select,[data-step="${wizardStep}"] button`)].find(el=>!el.disabled&&el.getClientRects().length);(focus||$('wizardNext')).focus({preventScroll:true})}
}
function wizardOpen(){if(wizardSaving)return;invalidateWizardProbe();wizardStep=0;$('wizardForm').reset();wizardShow();if(!$('setupWizard').open)$('setupWizard').showModal();$('wLabel').focus()}
function wizardClose(){if(wizardSaving)return;invalidateWizardProbe();$('setupWizard').close();$('wSecret').value=''}
function syncFilterSummary(){
 const count=Number($('accSort').value!=='online')+Number(!!$('groupFilter').value)+Number($('advancedAccounts').checked);
 $('accountFilterLabel').textContent=count?'筛选 · '+count:'筛选';
 $('accountFilterToggle').classList.toggle('has-filters',count>0);
}
function installHandlers(){
 $('routingDetails').addEventListener('toggle',()=>{if($('routingDetails').open&&STATE)renderRouting(STATE)});
 const toggle=$('accountFilterToggle'),filters=$('accountFilters');
 const openFilters=open=>{filters.dataset.open=String(open);toggle.setAttribute('aria-expanded',String(open))};
 toggle.onclick=()=>openFilters(toggle.getAttribute('aria-expanded')!=='true');
 filters.addEventListener('keydown',e=>{if(e.key==='Escape'&&matchMedia('(max-width:640px)').matches){openFilters(false);toggle.focus()}});
 filters.addEventListener('change',syncFilterSummary);
 $('panel-accounts').addEventListener('click',e=>{if(!e.target.closest('[data-reset-account-filters]'))return;$('search').value='';$('groupFilter').value='';document.querySelector('.acc-filter [data-filter="all"]').click();$('search').focus()});
 $('advancedAccounts').checked=localStorage.getItem('qqfarm-advanced-columns')==='1';document.body.classList.toggle('advanced-accounts',$('advancedAccounts').checked);$('advancedAccounts').onchange=e=>{document.body.classList.toggle('advanced-accounts',e.target.checked);localStorage.setItem('qqfarm-advanced-columns',e.target.checked?'1':'0')};$('groupFilter').onchange=()=>STATE&&render(STATE);
 $('btnQueueAll').onclick=()=>{const group=$('groupFilter').value;return queuePush((STATE?.accounts||[]).filter(a=>a.online&&(!group||STATE.routing?.accounts?.[keyOf(a)]?.group===group)).map(keyOf))};$('btnPushAll').onclick=$('btnQueueAll').onclick;
 pushOne=b=>queuePush([`${b.dataset.self}:${b.dataset.proto}`]);$('bulkPush').onclick=()=>queuePush([...selected]);$('bulkBroadcast').onclick=()=>queuePush([...selected],'all');
 const previousPanelAction=panelAction;panelAction=async(act,i)=>{if(act==='push')return queuePush((STATE?.accounts||[]).filter(a=>a.online).map(keyOf),STATE.config.panels[i].baseUrl);try{return await previousPanelAction(act,i)}catch(e){toast(e.message,false)}};
 // Capture drawer push buttons before legacy synchronous handlers.
 document.addEventListener('click',e=>{const button=e.target.closest('[data-dwpush],#dwBroadcast');if(!button)return;e.preventDefault();e.stopImmediatePropagation();const self=String($('drawer').dataset.self||'');const g=collectGroups(STATE).find(g=>String(g.self_id)===self);const a=g?.instances.find(a=>a.online);if(!a)return toast('账号不在线',false);queuePush([keyOf(a)],button.id==='dwBroadcast'?'all':STATE.config.panels[Number(button.dataset.dwpush)]?.baseUrl)},true);
 $('taskFilter').onchange=()=>STATE&&renderTasks(STATE);$('taskList').onclick=async e=>{const help=e.target.closest('[data-task-help]');if(help){const t=(Array.isArray(STATE?.tasks)?STATE.tasks:taskDetails).find(t=>t.id===help.dataset.taskHelp);if(!t)return;const h=taskFailureHelp(t),i=(STATE?.config?.panels||[]).findIndex(p=>p.baseUrl===t.panel_url);if(h.action==='accounts')return showTab('accounts');showTab('panels');if(i>=0){const card=[...document.querySelectorAll('[data-panel-url]')].find(n=>n.dataset.panelUrl===t.panel_url);card?.scrollIntoView({block:'center'});card?.focus({preventScroll:true});if(['edit','test'].includes(h.action))panelAction(h.action,i)}else toast('原目标面板已移除，请先检查任务详情',false);return}const c=e.target.closest('[data-cancel-task]'),r=e.target.closest('[data-retry-task]');if(!c&&!r)return;const b=c||r;if(r){const t=(Array.isArray(STATE?.tasks)?STATE.tasks:taskDetails).find(t=>t.id===r.dataset.retryTask);if(t?.status==='interrupted'&&!await confirmAction('结果尚未确认。请先核实面板中的账号状态，仍要再次推送？',{title:'重试中断任务',confirmText:'仍要重试',danger:true}))return}b.disabled=true;try{await api(c?'api/tasks/cancel':'api/tasks/retry',{id:c?c.dataset.cancelTask:r.dataset.retryTask});await load()}catch(e){toast(e.message,false)}finally{b.disabled=false}};
 $('clearTasks').onclick=async()=>{
  if(tasksClearing||$('clearTasks').disabled)return;
  if(!await confirmAction('清理所有已结束的任务日志（成功、跳过、失败、取消和中断）？\n排队、执行中及等待重试的任务、历史记录和今日统计均保留。\n清理后无法恢复，也无法从任务中心重试已删除的失败或中断任务；中断任务请先核实面板状态。',{title:'清理任务日志',confirmText:'清理已结束日志',danger:true}))return;
  tasksClearing=true;renderTaskSummary(STATE);
  try{
   if(taskFetch)await taskFetch;
   const j=await api('api/tasks/clear',{});
   if(LOAD_PROMISE)await LOAD_PROMISE;
   taskDetails=Array.isArray(j.tasks)?j.tasks:[];
   if(STATE){STATE.tasks=taskDetails;STATE.task_summary=j.task_summary;taskDetailsRevision=taskRevision(STATE);renderTasks(STATE)}
   toast(`已清理 ${j.removed} 条已结束任务日志`);await load();
  }catch(e){toast('清理失败：'+e.message,false)}finally{tasksClearing=false;if(STATE)renderTaskSummary(STATE)}
 };
 $('retryFailed').onclick=async()=>{const failed=(Array.isArray(STATE?.tasks)?STATE.tasks:taskDetails).filter(t=>t.kind!=='levelup'&&['failed','interrupted'].includes(t.status));if(!failed.length||!await confirmAction(`仅重试 ${failed.length} 项失败 / 中断任务？已成功项不会重放。中断任务请先核实面板状态。`,{title:'重试失败任务',confirmText:'确认重试'}))return;try{for(const t of failed)await api('api/tasks/retry',{id:t.id});toast('失败任务已重新排队');load()}catch(e){toast(e.message,false)}};
 $('cfg').addEventListener('input',()=>{if(!settingsDirty)settingsBaseRevision=STATE?.config_revision||'';settingsRevision++;settingsDirty=true;$('saveRow').classList.add('dirty-on');syncDisabledSettings()});$('cfg').addEventListener('change',()=>{if(!settingsDirty)settingsBaseRevision=STATE?.config_revision||'';settingsRevision++;settingsDirty=true;$('saveRow').classList.add('dirty-on');syncDisabledSettings()});
 $('btnSave').onclick=async()=>{
  if(settingsSaving||configRestoring)return;
  const invalid=$('cfg').querySelector('input:invalid,select:invalid,textarea:invalid');if(invalid){const section=invalid.closest('.settings-section');if(section)section.open=true;invalid.focus();invalid.reportValidity();return}
  settingsSaving=true;syncConfigActions();
  const b=$('btnSave'),revision=settingsRevision,label=b.innerHTML;b.disabled=true;b.textContent='保存中…';b.setAttribute('aria-busy','true');
  try{
   const j=await api('api/config',{expectedRevision:settingsBaseRevision,farm:{enabled:$('f_enabled').checked,pushOnLogin:$('f_pushOnLogin').checked,refreshMinutes:Number($('f_refreshMinutes').value)||0,staleHours:Number($('f_staleHours').value)||0,panelStrategy:$('f_panelStrategy').value,maxConcurrent:Number($('f_maxConcurrent').value)||2,circuitFails:Number($('f_circuitFails').value)||5,circuitCooldownMinutes:Number($('f_circuitCooldownMinutes').value)||5,autoRepair:$('f_autoRepair').checked,repairMinutes:Number($('f_repairMinutes').value)||30}});
   if(revision===settingsRevision){settingsDirty=false;$('saveRow').classList.remove('dirty-on')}
   if(j.state){settingsBaseRevision=j.state.config_revision||'';render(j.state);}
   toast(settingsDirty?'本次设置已保存，保存期间的新修改尚未保存':'设置已保存，立即生效');
  }catch(e){toast('保存失败：'+e.message,false)}finally{settingsSaving=false;b.innerHTML=label;b.removeAttribute('aria-busy');syncConfigActions()}
 };
 window.addEventListener('beforeunload',e=>{if(settingsDirty||routingDirty){e.preventDefault();e.returnValue=''}});
 $('addGroup').onclick=()=>{const name=$('newGroupName').value.trim();if(!name||[...name].length>40)return toast('分组名称需为 1–40 个字符',false);if(Object.hasOwn(routingDraft.groups,name))return toast('分组已存在',false);routingDraft.groups[name]=[];const draft=routingDraft;renderRouting({...STATE,routing:draft},true);routingMark();$('newGroupName').value=''};
 $('groupRoutes').onchange=e=>{const el=e.target.closest('[data-group-target]');if(el){routingDraft.groups[el.dataset.groupTarget]=selectedValues(el);routingMark()}};
 $('groupRoutes').onclick=async e=>{const b=e.target.closest('[data-delete-group]');if(!b)return;const g=b.dataset.deleteGroup;if(!await confirmAction(`删除分组「${g}」？其中账号改为未分组。`,{title:'删除分组',confirmText:'删除分组',danger:true}))return;delete routingDraft.groups[g];for(const p of Object.values(routingDraft.accounts))if(p.group===g)p.group='';const draft=routingDraft;renderRouting({...STATE,routing:draft},true);routingMark()};
 $('accountPolicies').onchange=e=>{const row=e.target.closest('[data-policy-key]');if(!row)return;routingDraft.accounts[row.dataset.policyKey]={group:row.querySelector('[data-policy-group]').value,targets:selectedValues(row.querySelector('[data-policy-targets]')),paused:row.querySelector('[data-policy-paused]').checked};routingMark()};
 $('reloadRouting').onclick=()=>readLatestSettings(true);
 $('reloadSettings').onclick=()=>readLatestSettings(false);
 $('saveRouting').onclick=async()=>{
  if(routingSaving||configRestoring)return;routingSaving=true;
  const b=$('saveRouting'),revision=routingRevision;b.disabled=true;
  try{
   const j=await api('api/routing',{routing:routingDraft,expectedRevision:routingBaseRevision});
   if(revision===routingRevision)routingDirty=false;
   STATE.routing=j.routing;STATE.routing_revision=j.revision;routingBaseRevision=j.revision||routingBaseRevision;render(STATE);
   toast(routingDirty?'本次路由已保存，保存期间的新修改尚未保存':'分组与路由已保存');
  }catch(e){toast(e.message,false)}finally{routingSaving=false;b.disabled=!routingDirty}
 };
 $('historyQuery').onsubmit=e=>{e.preventDefault();if(!validateHistoryRange(true)||historyClearing)return;historyOffset=0;refreshHistory()};
 for(const id of ['histFrom','histTo'])$(id).addEventListener('input',()=>$('histTo').setCustomValidity(''));
 $('histPrev').onclick=()=>{if(historyLoading||historyClearing)return;historyOffset=Math.max(0,historyOffset-50);refreshHistory()};
 $('histNext').onclick=()=>{if(historyLoading||historyClearing)return;historyOffset+=50;refreshHistory()};
 $('historyRetry').onclick=()=>refreshHistory();
 $('exportHistory').onclick=async()=>{
  if(historyExporting||historyClearing||!validateHistoryRange(true))return;
  historyExporting=true;const b=$('exportHistory'),label=b.textContent;b.textContent='导出中…';b.setAttribute('aria-busy','true');syncHistoryControls();
  try{download(await api('api/history/export?'+historyParams()),'qqfarm-history-redacted.json');toast('已导出当前筛选下的脱敏历史')}
  catch(e){toast('导出失败：'+e.message,false)}finally{historyExporting=false;b.textContent=label;b.removeAttribute('aria-busy');syncHistoryControls()}
 };
 $('clearHistory').onclick=async()=>{
  if(historyClearing||!await confirmAction('清空全部历史记录？今日累计统计和任务中心日志将保留。',{title:'清空历史记录',confirmText:'清空记录',danger:true}))return;
  historyClearing=true;historyController?.abort();historyRequest++;historyLoading=false;syncHistoryControls();
  const b=$('clearHistory'),label=b.textContent;b.textContent='清空中…';b.setAttribute('aria-busy','true');
  try{await api('api/history_clear',{});historyOffset=0;historyTotal=0;setHTML('historyResults','<div class="empty">此条件下没有记录</div>');$('histPage').textContent='0–0 / 0';await refreshHistory();toast('历史记录已清空，今日统计和任务日志已保留');await load()}
  catch(e){toast('清空失败：'+e.message,false)}finally{historyClearing=false;b.textContent=label;b.removeAttribute('aria-busy');syncHistoryControls()}
 };
 syncHistoryControls();
 $('setupStart').onclick=wizardOpen;$('btnAddPanel').onclick=wizardOpen;$('btnGoPanels').onclick=()=>{showTab('panels');wizardOpen()};$('wizardClose').onclick=wizardClose;
 $('setupWizard').addEventListener('cancel',e=>{if(wizardSaving){e.preventDefault();return}invalidateWizardProbe();$('wSecret').value=''});
 $('setupWizard').addEventListener('close',()=>{if(!$('setupWizard').open){invalidateWizardProbe();$('wSecret').value=''}});
 $('wizardBack').onclick=()=>{if(wizardSaving)return;wizardStep=Math.max(0,wizardStep-1);wizardShow()};
 $('wizardForm').addEventListener('input',invalidateWizardProbe);$('wMode').onchange=()=>{invalidateWizardProbe();wizardShow()};
 $('wizardProbe').onclick=async()=>{
  if(wizardProbeController||wizardSaving)return;
  const controller=new AbortController(),revision=wizardRevision;wizardProbeController=controller;wizardChecked=null;syncWizardButtons();$('wizardProbeResult').textContent='正在检测…';
  try{
   const j=await api('api/setup/probe',{panel:wizardCandidate()},controller.signal);
   if(revision!==wizardRevision||!$('setupWizard').open)return;
   wizardChecked=j.result;$('wizardProbeResult').textContent=`连接正常 · ${j.result.ms} ms · 读取到 ${j.result.accounts} 个账号（${j.result.running} 个运行中）`;
  }catch(e){if(revision===wizardRevision&&!controller.signal.aborted&&$('setupWizard').open){wizardChecked=null;$('wizardProbeResult').textContent='检测失败：'+e.message}}
  finally{if(wizardProbeController===controller){wizardProbeController=null;syncWizardButtons()}}
 };
 $('wizardForm').onsubmit=async e=>{
  e.preventDefault();if(wizardSaving)return;
  try{
   if(wizardStep===0){
    const p=wizardCandidate();let u;try{u=new URL(p.baseUrl)}catch{throw Error('请输入有效的 HTTP/HTTPS 面板地址')}
    if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search||u.hash)throw Error('请输入有效的 HTTP/HTTPS 面板地址');
    if((STATE?.config?.panels||[]).some(p=>p.baseUrl===u.href.replace(/\/$/,'')))throw Error('该面板已存在，请在面板卡片中编辑');
   }
   if(wizardStep===1){if(!$('wSecret').value.trim())throw Error('请填写凭据');if($('wMode').value==='admin'&&!$('wUser').value.trim())throw Error('请填写管理员用户名')}
   if(wizardStep>=2&&!wizardChecked)throw Error('请先检测当前配置的连接并读取账号');
   if(wizardStep===2){const p=wizardCandidate();$('wizardReview').innerHTML=`<p><strong>${esc(p.label||'新面板')}</strong></p><p>${esc(p.baseUrl)}</p><p>已读取 ${wizardChecked.accounts} 个账号，其中 ${wizardChecked.running} 个运行中。</p>`}
   if(wizardStep<3){wizardStep++;wizardShow();return}
   wizardSaving=true;syncWizardButtons();
   const ps=[...(STATE.config.panels||[]),wizardCandidate()];if(ps.length>8)throw Error('最多支持 8 个面板');
   await savePanels(ps,STATE.config.activePanel||0);wizardSaving=false;wizardClose();toast('面板已保存，可在账号页确认目标后推送');load();
  }catch(err){$('wizardError').textContent=err.message}finally{wizardSaving=false;syncWizardButtons()}
 };
}
addUI();installHandlers();skeleton();load();


document.getElementById('taskList').addEventListener('click',async event=>{
 const button=event.target.closest('[data-level-check],[data-level-resolve]');if(!button||button.disabled)return;
 const resolve=!!button.dataset.levelResolve,id=button.dataset.levelResolve||button.dataset.levelCheck;
 if(resolve&&!await confirmAction('确认已在框架核实该任务？此操作仅结束待确认记录，不会补挂或撤销远端操作。',{title:'结束待确认记录'}))return;
 button.disabled=true;try{await window.levelupUI.repairAction(id,resolve);await refreshTasks(true);await load();toast(resolve?'记录已结束':'已查询框架结果');}catch(error){toast(error.message,false)}finally{if(button.isConnected)button.disabled=false}
});

$('panel-settings').insertAdjacentHTML('beforeend',`<section class="card" id="settingsBackup" aria-labelledby="settingsBackupTitle"><div class="card-head"><h2 id="settingsBackupTitle">备份与恢复</h2></div><div class="backup-options"><section class="backup-option" aria-labelledby="bundleTitle"><h3 id="bundleTitle">完整设置备份</h3><p>农场设置、分组与路由、备注，以及等级机器人配置、项目简称和回复模板。</p><div class="bundle-actions"><button type="button" class="btn" id="exportBundle">导出完整备份</button><button type="button" class="btn" id="importBundle">选择完整备份并预览</button><input type="file" id="bundleFile" accept=".json,application/json" hidden></div><p id="bundleStatus" class="hint" role="status"></p></section><section class="backup-option" aria-labelledby="farmBackupTitle"><h3 id="farmBackupTitle">农场配置备份</h3><p>仅包含农场推送设置和面板配置。可导入旧版配置文件，或恢复服务器保存的配置快照。</p><div class="bundle-actions" id="farmBackupActions"></div><div class="backup-rollback"><label for="cfgBackupSelect">服务器配置快照</label><div id="farmBackupSnapshots"></div></div></section></div><details class="backup-notes"><summary>备份范围与凭据说明</summary><p>两种备份均导出已保存的设置，不含未保存草稿与面板密码、Token、访问 Code。恢复时保留同地址的现有凭据，新面板需重新填写。框架每日计划、登录会话、运行任务和历史记录不包含在备份中。</p></details></section>`);
$('farmBackupActions').append($('btnCfgExport'),$('btnCfgImport'),$('cfgFile'));
$('farmBackupSnapshots').append($('cfgBackupSelect'),$('btnCfgRollback'));

let bundleBusy=false;
function bundleLock(busy){bundleBusy=busy;$('exportBundle').disabled=$('importBundle').disabled=busy;}
$('exportBundle').onclick=async()=>{
 if(bundleBusy)return;bundleLock(true);
 try{const data=await api('api/backup/export');download(data,'qqfarm-settings-backup.json');$('bundleStatus').textContent='已导出已保存的全部设置；未保存草稿不包含在内。';}
 catch(error){$('bundleStatus').textContent=error.message}finally{bundleLock(false)}
};
$('importBundle').onclick=()=>{if(!bundleBusy)$('bundleFile').click()};
$('bundleFile').onchange=async()=>{
 const file=$('bundleFile').files?.[0];$('bundleFile').value='';if(!file||bundleBusy)return;
 if(file.size>2*1024*1024){$('bundleStatus').textContent='备份不能超过 2MB';return}
 bundleLock(true);
 try{
  if(settingsSaving||routingSaving||window.levelupUI?.isBusy())throw Error('请等待当前保存或计划请求结束。');
  if(settingsDirty||routingDirty||window.levelupUI?.hasDraft())throw Error('请先保存或放弃当前草稿，再恢复完整设置。');
  const bundle=JSON.parse(await file.text());
  const preview=await api('api/backup/preview',{bundle});
  const description=(preview.changes||[]).map(c=>c.field+'：'+c.before+' → '+c.after).join('\n')||'设置没有变化';
  if(!await confirmAction(description+'\n\n'+preview.note,{title:'预览完整设置恢复',confirmText:'恢复这些设置'}))return;
  if(settingsDirty||routingDirty||window.levelupUI?.hasDraft())throw Error('页面产生了新的草稿，请先处理再恢复。');
  configRestoring=true;syncDisabledSettings();$('routingDetails').inert=true;$('panel-levelup').inert=true;$('panel-panels').inert=true;$('settingsBackup').setAttribute('aria-busy','true');
  if(LOAD_PROMISE)await LOAD_PROMISE;await window.levelupUI?.settleRefresh();
  const result=await api('api/backup/restore',{bundle,expected:preview.expected,fingerprint:preview.fingerprint});
  if(result.state){lastRoutingSignature='';render(result.state);}await window.levelupUI?.reload(false,true);
  $('bundleStatus').textContent='全部设置已恢复；运行任务和历史记录保留。';toast('全部设置已恢复');
 }catch(error){$('bundleStatus').textContent='恢复未完成：'+error.message;toast(error.message,false)}
 finally{configRestoring=false;syncDisabledSettings();$('routingDetails').inert=false;$('panel-levelup').inert=false;$('panel-panels').inert=false;$('settingsBackup').removeAttribute('aria-busy');bundleLock(false)}
};

// Refract the backdrop only. Each rounded rectangle uses its own normal map.
;(() => {
  const maps=document.getElementById('lensMaps');
  if(!maps || !window.ResizeObserver || !CSS.supports('backdrop-filter','url(#glass)'))return;
  const reduced=matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)');
  const tiles=[...document.querySelectorAll('.stats .stat[data-stat],.levelup-panel .metric')];
  const ns='http://www.w3.org/2000/svg';
  function svg(tag,attrs){
    const node=document.createElementNS(ns,tag);
    for(const [k,v] of Object.entries(attrs))node.setAttribute(k,v);
    return node;
  }
  function draw(tile){
    const w=tile.offsetWidth,h=tile.offsetHeight;
    if(!w||!h||reduced.matches)return;
    const id='tideLens'+tiles.indexOf(tile);
    const old=document.getElementById(id);
    const radius=parseFloat(getComputedStyle(tile).borderTopLeftRadius);
    const size=[w,h,radius].join('-');
    if(old?.dataset.size===size)return;
    const c=document.createElement('canvas');c.width=w;c.height=h;
    const ctx=c.getContext('2d');if(!ctx)return;
    const map=ctx.createImageData(w,h);
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
      const dx=x-Math.min(w-radius,Math.max(radius,x));
      const dy=y-Math.min(h-radius,Math.max(radius,y));
      const len=Math.hypot(dx,dy), depth=Math.max(0,radius-len);
      const bend=len && depth<12 ? -120*Math.pow(1-depth/12,2)/len : 0;
      const i=(y*w+x)*4;
      map.data[i]=128+dx*bend;map.data[i+1]=128+dy*bend;map.data[i+3]=255;
    }
    ctx.putImageData(map,0,0);
    const filter=svg('filter',{id,x:0,y:0,width:'100%',height:'100%','color-interpolation-filters':'sRGB'});
    filter.dataset.size=size;
    filter.append(svg('feImage',{href:c.toDataURL(),width:'100%',height:'100%',preserveAspectRatio:'none',result:'normals'}),
      svg('feDisplacementMap',{in:'SourceGraphic',in2:'normals',scale:31,xChannelSelector:'R',yChannelSelector:'G'}));
    if(old)old.replaceWith(filter);else maps.append(filter);
    tile.style.setProperty('--bend','blur(3px) url(#'+id+')');
  }
  const observer=new ResizeObserver(entries=>entries.forEach(e=>draw(e.target)));
  function sync(){observer.disconnect();if(!reduced.matches)tiles.forEach(t=>observer.observe(t))}
  reduced.addEventListener?.('change',sync);sync();
})();
