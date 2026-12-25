window.levelupUI = ((notify) => {
'use strict';
const panel = document.getElementById('panel-levelup');
if (!panel) return;
const $ = id => panel.querySelector('#' + id);
const mainTab = document.getElementById('tab-levelup');
let configRevision = '';
let csrf = '', saved = null, dirty = false, pendingRefresh = null, timer = null;
let onlinePads = [], projectPads = [], selectedPadKey = null, linkedFarmQQ = '';
let projectSyncing = false, saving = false;
const titles={robot:['机器人配置','选好机器人，其他交给 QQ 对话。','bot'],policy:['执行设置','控制验证与登录偏好，保留框架原有调度。','sliders'],projects:['项目简称','简称会用于私聊显示，用户也可以用简称控制项目。','grid'],replies:['指令模板','逐条编辑机器人回复，保存前可查看私聊预览。','chat']};
const syncedNames = new Set();
let templateCatalog = [];
let draftReplies = new Map();
const templateToken = /\{\{([^{}\n]+)\}\}/g;

const padKey = bot => bot.qq + ':' + bot.protocol_id;

function syncProjectButton() {
  $('syncProjects').disabled = projectSyncing || !$('projectAccount').value;
}

function updateProjectAccounts(bots, configuredQQ) {
  const select = $('projectAccount');
  if (planBusy && $('projectAccount').disabled) return;
  const previous = select.value;
  projectPads = bots;
  onlinePads = bots.filter(bot => bot.online);
  if (selectedPadKey === null) {
    const preferred = linkedFarmQQ
      ? bots.find(bot => String(bot.qq) === linkedFarmQQ)
      : bots.find(bot => bot.qq === configuredQQ) || onlinePads[0] || bots[0];
    if (preferred) selectedPadKey = padKey(preferred);
  }
  const keys = bots.map(padKey);
  const labels = bots.map(bot => bot.qq + ' · Pad ID ' + bot.protocol_id + (bot.online ? '' : ' · 离线'));
  if (select.options.length !== keys.length + 1 || keys.some((key, index) => select.options[index + 1].value !== key || select.options[index + 1].text !== labels[index])) {
    select.replaceChildren(new Option('请选择账号', ''));
    for (const [index, bot] of bots.entries()) {
      select.add(new Option(labels[index], padKey(bot)));
    }
  }
  const next = keys.includes(selectedPadKey) ? selectedPadKey : '';
  if (select.value !== next) select.value = next;
  if (previous !== next) { $('catalogNote').textContent = ''; switchPlanAccount(); }
  let hint = '';
  if (!select.value && selectedPadKey) hint = '所选 NT Pad 实例已移除，草稿仍保留在此页面。';
  else if (linkedFarmQQ && selectedPadKey === null) hint = '该农场账号暂无 NT Pad 实例。';
  else if (bots.length === 0) hint = '暂无 NT Pad 账号。';
  else if (select.value && !onlinePads.some(bot => padKey(bot) === select.value)) hint = '账号已离线，仍可读取计划；保存时以框架返回结果为准。';
  if ($('projectAccountHint').textContent !== hint) $('projectAccountHint').textContent = hint;
  syncProjectButton();
}

function filterProjects() {
  const query = $('projectSearch').value.trim().toLocaleLowerCase();
  const rows = $('projectRows').children;
  let visible = 0;
  for (const row of rows) {
    const matches = !query || Array.from(row.querySelectorAll('input'))
      .some(input => input.value.toLocaleLowerCase().includes(query));
    row.classList.toggle('hidden', !matches);
    if (matches) visible++;
  }
  $('projectEmpty').classList.toggle('hidden', rows.length > 0);
  const result = query ? (visible ? `显示 ${visible} / ${rows.length} 个项目` : '未找到匹配的项目。') : '';
  if ($('projectResults').textContent !== result) $('projectResults').textContent = result;
}

function addProjectRow(name = '', alias = '', official = false) {
  const row = document.createElement('div');
  row.className = 'project-row';
  function field(kind, label, value, limit) {
    const wrapper = document.createElement('label');
    wrapper.className = 'field';
    const caption = document.createElement('span');
    caption.className = 'template-field-label';
    caption.textContent = label;
    const input = document.createElement('input');
    input.className = 'input';
    input.dataset.field = kind;
    input.value = value;
    input.autocomplete = 'off';
    input.maxLength = limit * 2;
    wrapper.append(caption, input);
    row.append(wrapper);
    return input;
  }
  const original = field('name', '官方原名', name, 120);
  original.readOnly = official;
  original.title = name;
  original.placeholder = '例如：去日签卡打一次卡';
  const short = field('alias', '自定义简称', alias, 24);
  short.placeholder = '留空时显示原名';
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'button flat';
  remove.textContent = official ? '清空简称' : '移除';
  remove.addEventListener('click', () => {
    if (official) {
      short.value = '';
      short.focus();
    } else {
      row.remove();
      filterProjects();
    }
    setDirty(true);
  });
  row.append(remove);
  $('projectRows').append(row);
  return original;
}

function applyProjectAliases(aliases) {
  $('projectRows').replaceChildren();
  const names = new Set([...syncedNames, ...Object.keys(aliases)]);
  for (const name of names) {
    addProjectRow(name, Object.hasOwn(aliases, name) ? aliases[name] : '', syncedNames.has(name));
  }
  filterProjects();
}

function readProjectAliases() {
  const aliases = Object.create(null);
  const projectNames = new Set();
  const usedAliases = new Set();
  for (const row of $('projectRows').children) {
    const name = row.querySelector('[data-field="name"]').value.trim();
    const alias = row.querySelector('[data-field="alias"]').value.trim();
    if (!name && !alias) continue;
    if (!name) throw Error('请填写简称对应的官方原名');
    if (projectNames.has(name)) throw Error('官方项目「' + name + '」已添加，请合并重复行');
    projectNames.add(name);
    if (!alias) continue;
    if ([...name].length > 120 || [...alias].length > 24) throw Error('官方原名最多 120 字，简称最多 24 字');
    if (usedAliases.has(alias)) throw Error('简称「' + alias + '」已被其他项目使用');
    aliases[name] = alias;
    usedAliases.add(alias);
  }
  for (const [name, alias] of Object.entries(aliases)) {
    if (alias !== name && projectNames.has(alias)) throw Error('简称「' + alias + '」与其他项目原名冲突');
  }
  return aliases;
}

$('projectSearch').addEventListener('input', filterProjects);
$('projectSearch').addEventListener('keydown', event => {
  if (event.key === 'Enter') event.preventDefault();
});
$('projectRows').addEventListener('focusout', event => {
  const row = event.target.closest('.project-row');
  if ($('projectSearch').value.trim() && !row?.contains(event.relatedTarget)) filterProjects();
});
$('addProject').addEventListener('click', () => {
  $('projectSearch').value = '';
  const name = addProjectRow();
  filterProjects();
  name.focus();
  setDirty(true);
});
$('projectAccount').addEventListener('change', event => {
  selectedPadKey = event.target.value;
  $('projectAccountHint').textContent = '';
  $('catalogNote').textContent = '';
  syncProjectButton();
});
$('syncProjects').addEventListener('click', async () => {
  const account = $('projectAccount').value;
  if (projectSyncing || !account) return;
  const [qq, protocol_id] = account.split(':').map(Number);
  projectSyncing = true;
  syncProjectButton();
  $('syncProjects').textContent = '同步中…';
  $('catalogNote').textContent = '正在读取 QQ ' + qq + ' 的项目…';
  try {
    const {names} = await api('project-catalog', {qq, protocol_id});
    if ($('projectAccount').value !== account) return;
    const existing = new Set(Array.from($('projectRows').querySelectorAll('[data-field="name"]'), input => input.value.trim()));
    for (const name of names) {
      syncedNames.add(name);
      if (!existing.has(name)) {
        addProjectRow(name, '', true);
        existing.add(name);
      }
    }
    filterProjects();
    $('catalogNote').textContent = names.length
      ? '已读取 ' + names.length + ' 个项目。填写简称后保存。'
      : '该账号暂无可同步的项目，可更换账号或手动添加。';
  } catch (error) {
    if ($('projectAccount').value !== account) return;
    $('catalogNote').textContent = error.message;
    toast(error.message, true);
  } finally {
    projectSyncing = false;
    $('syncProjects').textContent = '同步项目';
    syncProjectButton();
  }
});

function currentReply() {
  return templateCatalog.find(entry => entry.id === $('replyChoice').value);
}

function updateReplyPreview() {
  const entry = currentReply();
  if (!entry) return;
  const text = $('replySource').value;
  const seen = new Map();
  const invalid = new Set();
  $('replyPreview').textContent = text.replace(templateToken, (marker, name) => {
    seen.set(name, (seen.get(name) || 0) + 1);
    if (Object.hasOwn(entry.tokens, name)) return entry.tokens[name];
    invalid.add(marker);
    return marker;
  });
  const missing = Object.keys(entry.tokens).filter(name => !seen.has(name));
  const extra = entry.id === 'menu' && Object.keys(entry.tokens).filter(name => seen.get(name) > 1);
  const rest = text.replace(templateToken, '');
  let warning = '';
  if (invalid.size) warning = '未知占位符：' + [...invalid].join('、');
  else if (rest.includes('{{') || rest.includes('}}')) warning = '有未写完整的占位符';
  else if (missing.length) warning = '请补回占位符：' + missing.join('、');
  else if (extra && extra.length) warning = '每个菜单指令只需保留一次：' + extra.join('、');
  else if (!text.trim() || [...text].length > 800) warning = '请输入 1–800 字，或恢复本条默认';
  $('replyValidation').textContent = warning;
  $('replyValidation').classList.toggle('show', Boolean(warning));
}

function showReply() {
  const entry = currentReply();
  if (!entry) return;
  const source = $('replySource');
  source.disabled = false;
  source.value = draftReplies.get(entry.id) ?? entry.default;
  $('resetReply').disabled = !draftReplies.has(entry.id);
  $('replyTokens').replaceChildren();
  // The backend catalog provides values from synthetic examples and fixed trigger words.
  const names = [...new Set(Array.from(entry.default.matchAll(templateToken), match => match[1]))];
  $('tokenHint').textContent = entry.id === 'menu'
    ? '六个指令词保持固定，可调整顺序、分隔符和其他文案。点击下方指令可插回占位符。'
    : names.length ? '点击占位符可插入到光标位置，预览会替换为示例内容。' : '这条回复可直接编辑文案。';
  for (const name of names) {
    const fixed = entry.tokens[name] === name;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button';
    button.dataset.fixed = fixed;
    button.textContent = name;
    button.title = '插入 {{' + name + '}}';
    button.addEventListener('click', () => {
      source.setRangeText('{{' + name + '}}', source.selectionStart, source.selectionEnd, 'end');
      source.focus();
      source.dispatchEvent(new Event('input', {bubbles: true}));
    });
    $('replyTokens').append(button);
  }
  updateReplyPreview();
}

function selectReplyGroup() {
  $('replyChoice').replaceChildren(...templateCatalog
    .filter(entry => entry.group === $('replyGroup').value)
    .map(entry => new Option(entry.name, entry.id)));
  showReply();
}

function initReplyCatalog(catalog) {
  templateCatalog = catalog;
  const groups = [...new Set(catalog.map(entry => entry.group))];
  $('replyGroup').replaceChildren(...groups.map(group => new Option(group, group)));
  selectReplyGroup();
}

$('replyGroup').addEventListener('change', selectReplyGroup);
$('replyChoice').addEventListener('change', showReply);
$('replySource').addEventListener('input', () => {
  const entry = currentReply();
  if (!entry) return;
  const text = $('replySource').value;
  if (text === entry.default) draftReplies.delete(entry.id);
  else draftReplies.set(entry.id, text);
  $('resetReply').disabled = !draftReplies.has(entry.id);
  updateReplyPreview();
});
$('resetReply').addEventListener('click', () => {
  const entry = currentReply();
  if (!entry) return;
  draftReplies.delete(entry.id);
  showReply();
  setDirty(true);
});

function toast(text, bad = false) { notify(text, !bad); }
async function api(path, data) {
  const response = await fetch('./levelup/api/' + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: data === undefined ? {} : {'Content-Type':'application/json','X-CSRF-Token':csrf,'X-MKNT-Web-Request':'1',...(path==='config'?{'If-Match':configRevision}:{})},
    body: data === undefined ? undefined : JSON.stringify(data),
    credentials: 'same-origin',
    signal: AbortSignal.timeout(20000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw Error(result?.message || '等级加速请求失败（HTTP ' + response.status + '）');
  return result;
}
function updateSaveState() {
  const state = $('saveState');
  const message = saving ? '正在保存…' : dirty ? '有未保存修改' : saved ? '已同步配置' : '读取配置中';
  if (state.textContent !== message) state.textContent = message;
  state.classList.toggle('dirty', dirty && !saving);
  $('saveConfig').disabled = $('resetConfig').disabled = !saved || !dirty || saving;
}

function setDirty(value) {
  dirty = value;
  mainTab.classList.toggle('has-draft', dirty);
  if (dirty) mainTab.setAttribute('aria-description', '有未保存修改');
  else mainTab.removeAttribute('aria-description');
  updateSaveState();
  $('saveError').classList.remove('show');
}
const levelTabs = [...panel.querySelectorAll('[data-view]')];
function switchView(next) {
  panel.dataset.view = next;
  $('saveError').classList.remove('show');
  for (const tab of levelTabs) {
    const active = tab.dataset.view === next;
    tab.classList.toggle('active',active);
    tab.setAttribute('aria-selected',String(active));
    tab.tabIndex = active ? 0 : -1;
    $(tab.getAttribute('aria-controls')).classList.toggle('hidden',!active);
  }
  $('panelTitle').textContent = titles[next][0];
  $('panelSub').textContent = titles[next][1];
  $('panelIcon').querySelector('use').setAttribute('href','#i-'+titles[next][2]);
}
$('levelTabs').addEventListener('keydown',event => {
  const index = levelTabs.indexOf(event.target);
  if (index < 0) return;
  const previous = 'ArrowLeft';
  const following = 'ArrowRight';
  const last = levelTabs.length - 1;
  const positions = {Home:0,End:last,[previous]:index === 0 ? last : index - 1,[following]:index === last ? 0 : index + 1};
  if (!Object.hasOwn(positions,event.key)) return;
  event.preventDefault();
  const target = levelTabs[positions[event.key]];
  switchView(target.dataset.view);
  target.focus();
});
function applyConfig(c){$('botQQ').value=c.bot_qq||'';$('botPID').value=c.bot_protocol_id===null||c.bot_protocol_id===undefined?'':String(c.bot_protocol_id);$('padPID').value=c.pad_protocol_id===null||c.pad_protocol_id===undefined?'':String(c.pad_protocol_id);$('linuxPID').value=c.linux_protocol_id===null||c.linux_protocol_id===undefined?'':String(c.linux_protocol_id);$('quickLogin').checked=!!c.quick_login;const value=String(c.session_minutes||15);if(!Array.from($('sessionMinutes').options).some(o=>o.value===value))$('sessionMinutes').add(new Option(value+' 分钟',value));$('sessionMinutes').value=value;$('adminURL').value=c.admin_url||(window.location.protocol==='https:'?window.location.origin:'');
  applyProjectAliases(c.task_aliases || {});
  draftReplies = new Map(Object.entries(c.reply_templates || {}));
  showReply();
  setDirty(false)}
function updateOptions(id,rows,type,label){const select=$(id),value=select.value;select.replaceChildren(new Option(label,''));rows.filter(p=>p.type===type).forEach(p=>select.add(new Option(type.toUpperCase()+' · ID '+p.id+(p.version?' · '+p.version:''),String(p.id))));if(value&&!Array.from(select.options).some(o=>o.value===value))select.add(new Option('当前配置 · ID '+value,value));select.value=value}
async function refresh() {
  if (!csrf) csrf = (await api('session')).csrf;
  if (!templateCatalog.length) initReplyCatalog((await api('reply-templates')).templates);
  const r = await api('status');
  const stateNames = {
    online:'已在线，可以接收等级指令', offline:'机器人离线，请先在后台登录',
    missing:'未找到匹配的 Pad 实例', unconfigured:'选择一个已在线的 Pad 账号',
    unknown:'暂时无法确认在线状态',
  };
  $('botValue').textContent = r.config.bot_qq || '未设置';
  $('botState').textContent = stateNames[r.bot_state] || '状态待确认';
  $('botState').dataset.state = r.bot_state || 'unknown';
  $('levelAccountCount').textContent = r.account_count ?? '—';
  $('flowCount').textContent = r.active_sessions || 0;
  $('botOptions').replaceChildren(...(r.bots || []).map(b => new Option(
    b.qq + ' · ' + (b.online ? '在线' : '离线') + ' · Pad ID ' + b.protocol_id, String(b.qq),
  )));
  updateOptions('botPID',r.protocols || [],'pad','自动识别唯一 Pad 实例');
  updateOptions('padPID',r.protocols || [],'pad','自动选择已启用协议');
  updateOptions('linuxPID',r.protocols || [],'linux','自动选择已启用协议');
  updateProjectAccounts(r.bots || [],r.config.bot_qq);
  const changed = !saved || JSON.stringify(saved) !== JSON.stringify(r.config);
  if (!dirty) configRevision = r.revision || configRevision;
  saved = r.config;
  if (!dirty && changed) applyConfig(saved);
  updateSaveState();
  const updated = r.directory_updated_at ? new Date(r.directory_updated_at).toLocaleTimeString('zh-CN',{hour12:false}) : '';
  $('levelUpdatedAt').textContent = updated ? '账号同步 '+updated+(r.directory_stale?' · 显示上次结果':'') : '等待同步框架账号';
  return r;
}

async function reload(show = false, force = false) {
  if (saving || configRestoring && !force) return;
  if (!pendingRefresh) {
    pendingRefresh = refresh().then(status => {
      $('levelLoadStatus').classList.remove('show');
      return status;
    }).catch(error => {
      $('levelLoadStatus').textContent = error.message;
      $('levelLoadStatus').classList.add('show');
      return null;
    }).finally(() => { pendingRefresh = null; });
  }
  const status = await pendingRefresh;
  if (show && panel.classList.contains('active')) {
    if (status) toast(status.directory_stale ? '正在刷新等级账号状态' : '等级状态已更新');
    else toast($('levelLoadStatus').textContent, true);
  }
}
let accountPlan = null, planOwner = '', planDirty = false, planBusy = false, planRequest = 0;
const planDrafts = new Map();
function rememberPlanDraft() {
  if (!planDirty || !accountPlan || !planOwner) return;
  planDrafts.set(planOwner, {data:accountPlan, enabled:$('planEnabled').checked, time:$('planTime').value, pc:$('planPC').value,
    tasks:[...$('planTasks').querySelectorAll('input:checked')].map(input=>input.value)});
}
function switchPlanAccount() {
  rememberPlanDraft();
  planRequest++;
  const owner = $('projectAccount').value, draft = planDrafts.get(owner);
  accountPlan=null;planOwner='';planDirty=false;$('planFields').classList.add('hidden');
  if (draft) {
    renderPlan(draft.data,owner);
    $('planEnabled').checked=draft.enabled;$('planTime').value=draft.time;$('planPC').value=draft.pc;
    $('planTasks').querySelectorAll('input').forEach(input=>input.checked=draft.tasks.includes(input.value));
    planDirty=true;
    planMessage('已保留此账号的未保存计划；保存时会核对框架版本');
  } else planMessage('请选择账号并读取计划'+(planDrafts.size?' · 其他账号有未保存草稿':''));
}
function planMessage(message) { $('planStatus').textContent=message; }
function renderPlan(data, owner) {
  accountPlan=data; planOwner=owner; planDirty=false;
  $('planFields').classList.remove('hidden');
  $('planEnabled').checked=!!data.settings.schedule_enabled;
  $('planTime').value=data.settings.schedule_time || '04:00';
  $('planPC').replaceChildren(new Option('框架自动匹配（执行时可创建 Linux 实例）',''));
  for(const item of data.linux||[])$('planPC').add(new Option('Linux · ID '+item.id+(item.online?' · 在线':' · 离线'),String(item.id)));
  const pid=data.settings.pc_protocol_id;
  if(pid!==undefined && pid!==null && ![...$('planPC').options].some(o=>o.value===String(pid)))$('planPC').add(new Option('当前关联 · ID '+pid,String(pid)));
  $('planPC').value=pid===undefined||pid===null?'':String(pid);
  $('planTasks').replaceChildren();
  for(const task of data.supported_tasks||[]) {
    const label=document.createElement('label'),check=document.createElement('input'),text=document.createElement('span');
    check.type='checkbox';check.value=task;check.checked=(data.selected_tasks||[]).includes(task);text.textContent=task;label.append(check,text);$('planTasks').append(label);
  }
  planMessage('计划已读取 · '+(data.settings.schedule_enabled?'每日 '+$('planTime').value+' 执行':'每日执行已暂停'));
}
async function readPlan() {
  const owner=$('projectAccount').value;if(!owner||planBusy)return;
  if(planDirty && !await window.confirmAction('重新读取将放弃此账号尚未保存的计划修改。',{title:'重新读取计划'}))return;
  const request=++planRequest;planBusy=true;$('loadPlan').disabled=true;planMessage('正在读取…');
  try {const [qq,protocol_id]=owner.split(':').map(Number);const data=await api('plan',{qq,protocol_id});if(request===planRequest && $('projectAccount').value===owner){planDrafts.delete(owner);renderPlan(data,owner);}}
  catch(error){if(request===planRequest)planMessage(error.message)}
  finally{planBusy=false;$('loadPlan').disabled=false;}
}
$('loadPlan').onclick=readPlan;
$('accountPlan').addEventListener('input',()=>{planDirty=true;planMessage('计划有未保存修改');});
$('projectAccount').addEventListener('change',switchPlanAccount);
async function saveAccountPlan(pause=false) {
  if(planBusy || !accountPlan || planOwner!==$('projectAccount').value)return;
  const owner=planOwner,request=++planRequest,[qq,protocol_id]=owner.split(':').map(Number);
  const tasks=[...$('planTasks').querySelectorAll('input:checked')].map(x=>x.value);
  const time=$('planTime').value;if(!/^\d{2}:\d{2}$/.test(time))return planMessage('请填写有效执行时间');
  planBusy=true;$('planFields').inert=true;$('loadPlan').disabled=true;$('projectAccount').disabled=true;
  planMessage('正在保存…');
  try {
    const data=await api('plan',{qq,protocol_id,save:true,revision:accountPlan.revision,tasks,schedule_enabled:pause?false:$('planEnabled').checked,schedule_time:time,pc_protocol_id:$('planPC').value===''?null:Number($('planPC').value)});
    planDrafts.delete(owner);
    if(request===planRequest && owner===$('projectAccount').value){renderPlan(data,owner);planMessage(pause?'每日执行已暂停':'计划已保存到框架');}
  }catch(error){planMessage(error.message+'；草稿已保留，可重新读取核对。')}
  finally{planBusy=false;$('planFields').inert=false;$('loadPlan').disabled=false;$('projectAccount').disabled=false;}
}
$('savePlan').onclick=()=>saveAccountPlan();$('pausePlan').onclick=()=>saveAccountPlan(true);
window.addEventListener('beforeunload',event=>{if(planDirty||planDrafts.size){event.preventDefault();event.returnValue=''}});
$('configForm').addEventListener('input', event => {
  if (!event.target.closest('#accountPlan') && !['projectAccount','projectSearch','replyGroup','replyChoice'].includes(event.target.id)) setDirty(true);
});
$('configForm').addEventListener('submit', async event => {
  event.preventDefault();
  if (!saved || !dirty || saving) return;
  saving = true;
  $('configFields').inert = true;
  $('saveError').classList.remove('show');
  updateSaveState();
  let applied = false;
  try {
    await pendingRefresh;
    const val = id => $(id).value === '' ? null : Number($(id).value);
    const qq = $('botQQ').value.trim();
    if (qq && !/^[1-9][0-9]{4,11}$/.test(qq)) {
      switchView('robot');
      throw Error('请输入有效的机器人 QQ 号');
    }
    const adminURL = $('adminURL');
    adminURL.value = adminURL.value.trim();
    if (!adminURL.checkValidity()) {
      switchView('policy');
      throw Error('请填写完整的后台 HTTPS 地址，例如 https://mengka.example.com');
    }
    let taskAliases;
    try {
      taskAliases = readProjectAliases();
    } catch (error) {
      $('projectSearch').value = '';
      filterProjects();
      switchView('projects');
      throw error;
    }
    const config = {
      ...saved,
      bot_qq: qq ? Number(qq) : 0,
      bot_protocol_id: val('botPID'),
      pad_protocol_id: val('padPID'),
      linux_protocol_id: val('linuxPID'),
      session_minutes: Number($('sessionMinutes').value),
      quick_login: $('quickLogin').checked,
      admin_url: adminURL.value,
      task_aliases: taskAliases,
      reply_templates: Object.fromEntries(draftReplies)
    };
    const result = await api('config', config);
    configRevision = result.revision;
    saved = result.config;
    applyConfig(saved);
    toast('已保存，新请求即时生效');
    applied = true;
  } catch (error) {
    $('saveError').textContent = error.message;
    $('saveError').classList.add('show');
    toast(error.message, true);
  } finally {
    saving = false;
    $('configFields').inert = false;
    updateSaveState();
    if (applied && panel.classList.contains('active')) reload();
  }
});
$('resetConfig').addEventListener('click', async () => {
  if (!saved || !dirty || saving) return;
  saving=true;$('configFields').inert=true;updateSaveState();
  try { await pendingRefresh;const latest = await api('status'); saved=latest.config; configRevision=latest.revision; applyConfig(saved); toast('已恢复最近保存的配置'); }
  catch(error) { toast(error.message,true); }
  finally{saving=false;$('configFields').inert=false;updateSaveState();}
});
levelTabs.forEach(button => button.addEventListener('click', () => switchView(button.dataset.view)));
panel.querySelectorAll('.copy').forEach(button => button.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(button.dataset.copy);
    toast('指令已复制');
  } catch {
    toast('请手动复制：' + button.dataset.copy, true);
  }
}));
window.addEventListener('beforeunload',event=>{if(dirty){event.preventDefault();event.returnValue=''}});
return {
  setVisible(visible) {
    clearInterval(timer);
    if (!visible) return;
    if (!document.hidden) reload();
    timer = setInterval(() => { if (!document.hidden) reload(); }, 15000);
  },
  selectAccount(qq, returnToAccount) {
    linkedFarmQQ = String(qq);
    $('returnFarmAccount').onclick = returnToAccount;
    selectedPadKey = null;
    $('linkedFarmQQ').textContent = linkedFarmQQ;
    $('linkedFarmAccount').classList.remove('hidden');
    $('catalogNote').textContent = '';
    switchView('projects');
    if (saved) updateProjectAccounts(projectPads, saved.bot_qq);
    panel.scrollIntoView({ block: 'start' });
    $('projectsTab').focus({ preventScroll: true });
  },
  async repairAction(id, resolve=false) {
    if(!csrf)csrf=(await api('session')).csrf;
    return api(resolve?'repairs/resolve':'repairs/check',{id});
  },
  hasDraft(){return dirty||planDirty||planDrafts.size>0},
  isBusy(){return saving||planBusy},
  settleRefresh(){return pendingRefresh},
  reload,
};
})(toast);
