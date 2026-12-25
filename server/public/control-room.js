/* Presentation layer for the existing authenticated conversation engine. */
window.createControlRoom = function (engine) {
  'use strict';
  const $ = id => document.getElementById(id);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
  const ic = name => `<svg class="ic" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const iconButton = (id, name, label) => `<button class="cr-icon" id="${id}" aria-label="${label}" title="${label}">${ic(name)}</button>`;
  const routeCache=new Map(),routeFetched=new Map(),routePending=new Map();
  const main = document.querySelector('body > main'); main.id = 'conversationSurface';
  const legacyNav = document.querySelector('body > aside'); legacyNav.id = 'projectDrawer';
  const scroll = main.querySelector('.scroll');
  const content = document.createElement('div'); content.className = 'focus-main';
  while (main.firstChild) content.append(main.firstChild);
  main.append(content);
  main.insertAdjacentHTML('afterbegin', `<nav id="focusNav" aria-label="Focus navigation"><button class="cr-logo" id="focusHome" title="Back to Control room">x0</button>${iconButton('focusBack','left','Back to Control room')}${iconButton('focusSearch','search','Search conversations')}${iconButton('focusNew','compose','New conversation')}<span class="sp"></span>${iconButton('focusAccounts','user','Accounts')}${iconButton('focusSettings','gear','Display settings')}</nav>`);
  // The existing toolbar actions remain wired; less-used actions live in More.
  main.querySelector('.topbar').insertAdjacentHTML('beforeend', `<button class="cr-secondary" id="chatActivity">${ic('users')}<span>Activity</span><small id="chatActivityCount"></small></button>${iconButton('chatTools','plug','Tools')}${iconButton('chatResults','results','Conversation results')}${iconButton('chatTerminal','console','Terminal view')}${iconButton('chatAgentTree','tree','Agent tree')}${iconButton('chatRefresh','refresh','Refresh conversation')}${iconButton('chatClose','x','Close conversation')}`);
  const shell = document.createElement('section'); shell.id = 'controlRoom'; shell.setAttribute('aria-label', 'Control room');
  shell.innerHTML = `<header class="cr-top"><button class="cr-logo" id="crHome">x0<span>x056</span></button><nav aria-label="Main navigation"><button id="crBoardTab" aria-current="page">Control room</button><button id="crAccountsTab">Accounts</button></nav><span class="sp"></span><span id="crConnection" class="cr-connection">Connecting</span>${iconButton('crProjects','folder','Projects')}${iconButton('crTheme','moon','Change theme')}${iconButton('crSettings','gear','Display settings')}${iconButton('crNotifications','bell','Notifications')}</header>
  <div id="crBoard" class="cr-page"><div class="cr-heading"><div><div class="cr-eyebrow">CONVERSATIONS</div><h1 id="crScopeTitle">All projects</h1><p id="crScopeSubtitle">Conversations across your workspace</p></div><div class="cr-actions">${iconButton('crScopeActions','more','Project actions')}<button id="crSelectToggle" class="cr-secondary">Select</button><button class="cr-primary" id="crNew">${ic('plus')} New conversation</button></div></div><div id="crStats" class="cr-stats"></div><div class="cr-tools"><div class="cr-tabs" role="group" aria-label="Conversation filter"><button data-filter="all" class="selected">All conversations</button><button data-filter="question">Needs input</button><button data-filter="active">Running</button><button data-filter="unread">Unread</button><button data-filter="draft">Draft</button><button data-filter="archived">Archived</button></div><label class="cr-search">${ic('search')}<input id="crSearch" type="search" placeholder="Search conversations…" aria-label="Search conversations" /></label><select id="crProjectFilter" aria-label="Filter by project"><option value="">All projects</option></select></div><div id="crBulkBar" class="workspace-bulk" hidden><strong>0 selected</strong><button id="crBulkAll">Select all matches</button><button id="crBulkClear">Clear</button><button data-bulk="archive">Archive</button><button data-bulk="restore">Restore</button><button data-bulk="tag">Tags</button><button data-bulk="titles">Suggest titles</button><button data-bulk="pin">Pin</button><button data-bulk="unpin">Unpin</button><button data-bulk="read">Mark read</button><button data-bulk="unread">Mark unread</button></div><div id="crBoardError" role="status"></div><div class="cr-board" id="crLanes"></div></div>
  <div id="crAccounts" class="cr-page" hidden></div><div id="crAutomations" class="cr-page" hidden><div class="cr-heading"><div><h1>Automations</h1><p>Scheduled messages and conversation autopilots.</p></div><button id="refreshAutomations" class="cr-secondary">Refresh</button></div><section id="automationAutopilots" aria-label="Conversation autopilots"></section><header class="automation-section-heading"><h2>Scheduled messages</h2></header><div id="automationContent"></div></div><div id="crToast" role="status" hidden></div>`;
  document.body.prepend(shell);
  $('automationAutopilots').insertAdjacentHTML('afterend', '<section id="automationQueue" class="automation-work" aria-label="Planned and queued messages"></section><section id="automationSessionTimers" class="automation-work" aria-label="Session timers"></section>');
  const workspace = document.createElement('div'); workspace.id = 'crWorkspace';
  $('crBoard').before(workspace);
  workspace.innerHTML = `<nav id="crProjectNav" aria-label="Projects"><header><span>Projects</span>${iconButton('crAddProject','plus','Add project')}</header><label class="cr-project-search">${ic('search')}<input id="crProjectSearch" type="search" aria-label="Find a project" placeholder="Find a project" /></label><div id="crProjectLinks"></div><button id="crManageProjects" class="cr-project-manage">${ic('folder')} Manage projects</button></nav>`;
  workspace.append($('crBoard'), $('crAccounts'), $('crAutomations'));
  workspace.insertAdjacentHTML('beforeend', `<div id="crArtifacts" class="cr-page" hidden><div class="cr-heading"><div><h1>Artifact library</h1><p>What your agents made, newest first. Pick an agent to see only its work.</p></div><div class="workspace-actions"><button id="artifactRefresh" class="cr-secondary">Refresh</button><button id="artifactAdd" class="cr-primary">Add output</button></div></div><div class="art-layout"><aside class="art-agents" aria-label="Agents"><label class="cr-search">${ic('search')}<input type="search" id="artifactAgentSearch" aria-label="Search agents and projects" placeholder="Search agents or projects…"></label><div id="artifactAgents" class="art-agent-list"></div></aside><section class="art-main" aria-label="Artifacts"><div class="art-toolbar"><label class="art-pick"><span>Agent</span><select id="artifactAgentPick" aria-label="Agent"></select></label><label class="cr-search">${ic('search')}<input type="search" id="artifactSearch" aria-label="Search artifacts" placeholder="Search titles and summaries…"></label><div class="cr-tabs" id="artifactKinds" role="group" aria-label="Artifact type"></div></div><p id="artifactSummary" class="art-summary" role="status" aria-live="polite"></p><div id="artifactItems" class="artifact-grid"></div><div class="art-more"><button id="artifactMore" class="cr-secondary" hidden>Load more</button></div></section></div></div><div id="crPlanner" class="cr-page" hidden><div class="cr-heading"><div><h1>Queue planner</h1><p>Schedule messages and decide what runs next.</p></div><div class="workspace-actions"><button id="plannerRefresh" class="cr-secondary">Refresh</button><button id="plannerAdd" class="cr-primary">Plan a message</button></div></div><div class="workspace-tools"><select id="plannerProject" aria-label="Queue project"></select><span class="cr-note">Messages run in order per conversation. Other conversations can run in parallel.</span></div><div id="plannerItems"></div></div>`);
  const primaryNav = shell.querySelector('.cr-top nav'); primaryNav.className = 'cr-primary-nav';
  $('crProjectNav').prepend(primaryNav);
  $('crBoardTab').innerHTML = ic('menu') + '<span>Control room</span>';
  $('crAccountsTab').innerHTML = ic('chart') + '<span>Dashboard</span>';
  primaryNav.insertAdjacentHTML('beforeend', '<button id="crAutomationsTab">'+ic('alarm')+'<span>Automations</span></button>');
  primaryNav.insertAdjacentHTML('beforeend','<button id="crArtifactsTab">'+ic('file')+'<span>Artifacts</span></button><button id="crPlannerTab">'+ic('menu')+'<span>Queue planner</span></button>');
  $('crProjectNav').insertAdjacentHTML('beforeend','<button id="sidebarSettings" class="cr-project-manage">'+ic('gear')+'Settings</button>');
  $('crHome').insertAdjacentHTML('afterend','<span id="crBreadcrumb">Workspace<span class="crumb-sep">/</span><span>Control room</span></span>');
  const projectVeil = document.createElement('div'); projectVeil.id='crProjectVeil'; projectVeil.hidden=true; shell.append(projectVeil);
  // Account selection stays next to the composer, in every presentation mode.
  // It sits on the quiet line under the composer pill (panel.html's .composer-footer),
  // beside the delivery dot; that line is built here only if the markup lacks it.
  let composerFooter = content.querySelector('.composer-footer');
  if (!composerFooter) { content.querySelector('.composer').insertAdjacentHTML('afterend', '<div class="composer-footer"></div>'); composerFooter = content.querySelector('.composer-footer'); }
  composerFooter.insertAdjacentHTML('beforeend', '<button id="sendAccountChip" class="send-account-chip" aria-haspopup="dialog" aria-expanded="false" aria-controls="sendAccountPicker"></button>');
  if($('deliveryStrip'))composerFooter.append($('deliveryStrip'));
  // A non-modal dialog used as a popover anchored to the chip (a bottom sheet on
  // phones): .open, .close() and the [open] attribute keep their meaning.
  const sendAccounts = document.createElement('dialog'); sendAccounts.id='sendAccountPicker'; sendAccounts.className='helper-menu acct-pop';sendAccounts.setAttribute('aria-label','Send with account'); document.body.append(sendAccounts);
  sendAccounts.addEventListener('close',()=>{const chip=$('sendAccountChip');chip.setAttribute('aria-expanded','false');document.dispatchEvent(new CustomEvent('x056:composer-menu'));const f=document.activeElement;if(!f||f===document.body||sendAccounts.contains(f))chip.focus({preventScroll:true});});
  sendAccounts.addEventListener('keydown',e=>{
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();sendAccounts.close();return;}
    if(e.key!=='ArrowDown'&&e.key!=='ArrowUp'&&e.key!=='Home'&&e.key!=='End')return;
    const items=[...sendAccounts.querySelectorAll('button:not(:disabled)')],i=items.indexOf(document.activeElement);if(!items.length)return;e.preventDefault();
    const n=e.key==='Home'?0:e.key==='End'?items.length-1:(i+(e.key==='ArrowDown'?1:items.length-1))%items.length;items[n].focus();
  });
  document.addEventListener('pointerdown',e=>{if(sendAccounts.open&&!sendAccounts.contains(e.target)&&!e.target.closest('#sendAccountChip'))sendAccounts.close();},true);
  window.addEventListener('resize',()=>placeSendAccounts());

  const preferences = document.createElement('dialog'); preferences.id = 'displayPreferences'; preferences.className = 'cr-dialog'; preferences.setAttribute('aria-label','Settings');
  preferences.innerHTML = '';
  document.body.append(preferences);


  let conversationLabelOrder = 'conversation';
  try { if (localStorage.getItem('x056_conversation_label_order') === 'project') conversationLabelOrder = 'project'; } catch {}
  document.body.dataset.conversationLabelOrder = conversationLabelOrder;
  document.body.dataset.conversationLabelTemplate = 'dynamic';
  function conversationLabels(project, conversation) {
    const provider=({codex:'Codex',claude:'Claude'})[conversation?(conversation.provider||'claude'):project?.provider]||'Provider unknown';
    const spaces=window.rcProjectSpaces,spaceId=conversation?.spaceId||spaces?.scopeOf(project,conversation?.sessionId);
    const parent=spaces?.list().find(p=>p.id===spaceId);
    const kind=project?.kind==='chat'?'Chat':'Work';
    const projectName=(parent?.name||(kind==='Chat'?'Standalone Chat':project?.name||'Unassigned Work'))+' · '+kind+' · '+provider;
    const conversationName=conversation?.title||'Conversation';
    return conversationLabelOrder === 'project' ? [projectName, conversationName] : [conversationName, projectName];
  }
  function conversationLabelText(project, conversation) { return conversationLabels(project, conversation).join(' · '); }
  function setConversationLabelOrder(value) {
    conversationLabelOrder = value === 'project' ? 'project' : 'conversation';
    document.body.dataset.conversationLabelOrder = conversationLabelOrder;
    try { localStorage.setItem('x056_conversation_label_order', conversationLabelOrder); } catch { toast('This browser could not save the label order.'); }
    updateTitle(); renderStage(); if (stagePicker.open) renderStagePicker(); if (runningDialog.open) renderRunningList();
    if (section === 'planner') renderPlanner();
    if (section === 'automations') loadAutomationAutopilots();
    if (section === 'artifacts') { art.ctx = artifactContext(); renderArtifactAgents(); loadArtifactGrid(); }
    document.dispatchEvent(new CustomEvent('x056:conversation-label-order', { detail: { value: conversationLabelOrder } }));
    renderBoard();
  }
  const sectionScroll = {board:0,accounts:0,automations:0,artifacts:0,planner:0,memory:0};
  let accountProvider = '', accountDays = '7', chartMetric = 'tokens', selectedSendAccount = '', pickerBusy = false;
  let conversationMeta={},bulkMode=false,bulkSelection=new Set(),bulkCandidates=[],plannerRows={};
  let recentLimit=10, selectedProject='', projectNavSignature='', sendAccountSignature='';
  let recentPreferences={days:7,max:20};
  let dismissedProjects=[],showDismissedProjects=false;
  const messageActivity=new Map(),messageMetadata=new Map();
  try{const saved=JSON.parse(localStorage.getItem('x056_dismissed_projects')||'[]');if(Array.isArray(saved))dismissedProjects=saved.filter(x=>typeof x==='string');}catch{}
  try{const saved=JSON.parse(localStorage.getItem('x056_recent_preferences')||'{}');if([1,7,30,0].includes(Number(saved.days)))recentPreferences.days=Number(saved.days);if([10,20,50].includes(Number(saved.max)))recentPreferences.max=Number(saved.max);}catch{}
  try { selectedProject=localStorage.getItem('x056_project_scope') || ''; } catch {}
  let mode = 'closed', section = 'board', boardFilter = 'all', renderTimer, accountTimer, returnFocus;
  let boardSignature = '', accountSignature = '', analytics = null, routing = null, analyticsError = '', requestVersion = 0;
  const stage=document.createElement('div');stage.id='conversationStage';stage.setAttribute('aria-label','Pinned conversations');
  stage.innerHTML=`<div id="stageShelf" hidden><button id="stagePrevious" class="stage-page" aria-label="Previous pinned conversations">${ic('up')}</button><div id="stageItems"></div><button id="stageNext" class="stage-page" aria-label="More pinned conversations">${ic('down')}</button><button id="stageAdd" class="stage-add" aria-label="Pin a conversation" title="Pin a conversation">${ic('plus')}</button></div><button id="stageToggle" aria-label="Pinned conversations" aria-expanded="false" aria-controls="stageShelf">${ic('chat')}<span id="stageCount" hidden></span></button>`;
  // Keep this at the viewport root: a transformed chat modal changes the
  // containing block of fixed descendants, making the dock jump or clip.
  document.body.append(stage);
  let stagePins=[],stageRecent=[],recentDismissed=[],stageDismissed=[],stageMode='pinned',showDismissedRecents=false,stageSignature='',stageCloseTimer,stageExpanded=false,stagePage=0,stageMotion=0,stageAnimations=[];
  try{const saved=JSON.parse(localStorage.getItem('x056_stage_pins')||'[]');if(Array.isArray(saved))stagePins=[...new Set(saved.filter(x=>typeof x==='string'))];}catch{}
  try{stageMode=localStorage.getItem('x056_stage_mode')===null?'recent':['recent','smart'].includes(localStorage.getItem('x056_stage_mode'))?localStorage.getItem('x056_stage_mode'):'pinned';for(const [key,set] of [['x056_stage_recent',v=>stageRecent=v],['x056_recent_dismissed',v=>recentDismissed=v],['x056_stage_dismissed',v=>stageDismissed=v]]){const value=JSON.parse(localStorage.getItem(key)||'[]');if(Array.isArray(value))set(value.filter(x=>typeof x==='string'));}}catch{}
  document.body.dataset.stageMode=stageMode;
  let stageHidden=false;
  try{stageHidden=localStorage.getItem('x056_stage_hidden')==='true';}catch{}
  document.body.dataset.stageHidden=String(stageHidden);
  stage.insertAdjacentHTML('afterbegin','<button id="stageHide" class="cr-icon" aria-label="Hide conversation switcher" title="Hide switcher">'+ic('x')+'</button>');
  function setStageHidden(hidden,save=true){
    stageHidden=hidden;document.body.dataset.stageHidden=String(hidden);stageExpanded=false;stageOpen(false);
    if(save)try{localStorage.setItem('x056_stage_hidden',String(hidden));}catch{toast('This browser could not save the switcher preference.');}
    const checkbox=$('stageVisible');if(checkbox)checkbox.checked=!hidden;
    $('stageMode')?.querySelectorAll('button').forEach(b=>b.disabled=hidden);
    renderStage();
  }
  $('stageHide').onclick=()=>{setStageHidden(true);toast('Switcher hidden. Show it again in Settings → General.',()=>setStageHidden(false));$('sidebarSettings').focus();};
  function saveRecents(){try{localStorage.setItem('x056_stage_recent',JSON.stringify(stageRecent.slice(0,30)));localStorage.setItem('x056_recent_dismissed',JSON.stringify(recentDismissed));localStorage.setItem('x056_stage_dismissed',JSON.stringify(stageDismissed));}catch{toast('This browser could not save recent conversations.');}}
  function rememberStage(){const state=engine.state();if(!state.sessionId)return;const id=stageKey(state.projectId,state.sessionId);stageRecent=[id,...stageRecent.filter(x=>x!==id)].slice(0,30);recentDismissed=recentDismissed.filter(x=>x!==id);stageDismissed=stageDismissed.filter(x=>x!==id);saveRecents();renderStage();}
  function dismissRecent(project,session){const id=stageKey(project,session);recentDismissed=[...new Set([...recentDismissed,id])];saveRecents();renderStage();refresh();toast('Conversation dismissed from recents.',()=>restoreRecent(project,session));}
  function restoreRecent(project,session){recentDismissed=recentDismissed.filter(x=>x!==stageKey(project,session));saveRecents();renderStage();refresh();}
  function restoreStage(project,session){stageDismissed=stageDismissed.filter(x=>x!==stageKey(project,session));saveRecents();renderStage();}
  function dismissStage(project,session){
    const id=stageKey(project,session),wasPinned=stageMode==='smart'&&isStagePinned(project,session);
    if(wasPinned)pinStage(project,session,false);
    stageDismissed=[...new Set([...stageDismissed,id])];saveRecents();renderStage();
    toast('Removed from switcher.',()=>{restoreStage(project,session);if(wasPinned)pinStage(project,session,true);});
  }
  function setStageMode(value){stageMode=['recent','smart'].includes(value)?value:'pinned';stagePage=0;document.body.dataset.stageMode=stageMode;try{localStorage.setItem('x056_stage_mode',stageMode);}catch{toast('This browser could not save the switcher mode.');}renderStage();}
  function stageCandidates(all = cards()) {
    const byId = new Map(all.map((x) => [stageKey(x.p.id, x.c.sessionId), x]));
    if (stageMode === 'pinned') return stagePins.map((id) => byId.get(id)).filter(Boolean);
    if (stageMode === 'smart') {
      const pins = stagePins.map((id) => byId.get(id)).filter(Boolean),
        pinIds = new Set(pins.map((x) => x.k)),
        recentIds = new Set(stageRecent.slice(0, 3));
      const eligible = all.filter(
        (x) =>
          !pinIds.has(x.k) &&
          !recentDismissed.includes(x.k) &&
          !stageDismissed.includes(x.k) &&
          !dismissedProjects.includes(x.p.id) &&
          !conversationMeta[x.k]?.archived &&
          (x.status === 'question' ||
            x.unread ||
            ['running', 'background'].includes(x.status) ||
            recentIds.has(x.k)),
      );
      const priority = (x) =>
        x.status === 'question' ? 4 : x.unread ? 3 : ['running', 'background'].includes(x.status) ? 2 : 1;
      eligible.sort((a, b) => priority(b) - priority(a) || b.time - a.time || a.k.localeCompare(b.k));
      const room = Math.max(0, 8 - pins.length),
        suggested = eligible.slice(0, room),
        lastOpened = eligible.find((x) => x.k === stageRecent[0]);
      if (room && lastOpened && !suggested.some((x) => x.k === lastOpened.k)) {
        if (suggested.length === room) suggested.pop();
        suggested.push(lastOpened);
      }
      return [...pins, ...suggested];
    }
    const opened = stageRecent.map((id) => byId.get(id)).filter(Boolean),
      running = all.filter((x) => ['running', 'background'].includes(x.status));
    const seen = new Set();
    return [...running, ...opened].filter((x) => {
      const id = stageKey(x.p.id, x.c.sessionId);
      if (seen.has(id) || recentDismissed.includes(id) || stageDismissed.includes(id)) return false;
      seen.add(id);
      return true;
    });
  }
  const compareProjects = (a,b) => a.p.name.localeCompare(b.p.name, undefined, {numeric:true,sensitivity:'base'}) || a.p.id.localeCompare(b.p.id);
  function stageKey(project,session){return project+'::'+session;}
  function isStagePinned(project,session){return stagePins.includes(stageKey(project,session));}
  function saveStage(){try{localStorage.setItem('x056_stage_pins',JSON.stringify(stagePins));}catch{toast('This browser could not save pinned conversations.');}}
  function pinStage(project,session,pinned){
    const id=stageKey(project,session);stagePins=stagePins.filter(x=>x!==id);if(pinned)stagePins.push(id);
    if(pinned){recentDismissed=recentDismissed.filter(x=>x!==id);stageDismissed=stageDismissed.filter(x=>x!==id);saveRecents();}saveStage();renderStage();refresh();if(stagePicker.open)renderStagePicker();
  }
  function stageOpen(value){
    clearTimeout(stageCloseTimer);
    if((stage.dataset.expanded==='true')===value){if(value)renderStage();return;}
    const generation=++stageMotion,shelf=$('stageShelf');stageAnimations.forEach(a=>a.cancel());stageAnimations=[];
    if(value){shelf.hidden=false;shelf.inert=false;renderStage();}else shelf.inert=true;
    stage.dataset.expanded=String(value);$('stageToggle').setAttribute('aria-expanded',String(value));updateStageToggle();
    const finish=()=>{if(generation===stageMotion&&!value)shelf.hidden=true;};
    if(matchMedia('(prefers-reduced-motion: reduce)').matches||matchMedia('(hover: none)').matches){finish();return;}
    const origin=$('stageToggle').getBoundingClientRect(),targets=[...shelf.querySelectorAll('.stage-item,.stage-add,.stage-page')].filter(el=>!el.hidden);
    stageAnimations=targets.map((el,index)=>{
      const rect=el.getBoundingClientRect(),fold={transform:`translate(${origin.x+origin.width/2-rect.x-rect.width/2}px,${origin.y+origin.height/2-rect.y-rect.height/2}px) scale(.85)`,opacity:0};
      return el.animate(value?[fold,{transform:'none',opacity:1}]:[{transform:'none',opacity:1},fold],{duration:value?220:160,delay:value?(targets.length-index-1)*14:0,easing:'cubic-bezier(.2,.75,.25,1)',fill:value?'backwards':'forwards'});
    });
    Promise.all(stageAnimations.map(a=>a.finished.catch(()=>{}))).then(finish);
  }
  function updateStageToggle(){
    const count=Number(stage.dataset.count||0),expanded=stage.dataset.expanded==='true';
    $('stageToggle').classList.toggle('stacked',count>1);$('stageToggle').classList.toggle('stacked-many',count>2);
    $('stageToggle').querySelector('use').setAttribute('href',expanded?'#i-down':count?'#i-chat':'#i-plus');
    $('stageCount').hidden=!count||expanded;
  }
  let stageCycle=[],stageCycleIndex=-1,stageCycleAt=0,stageClickQueue=Promise.resolve();
  $('stageToggle').onclick=()=>{
    const candidates=stageCandidates(),byId=new Map(candidates.map(x=>[stageKey(x.p.id,x.c.sessionId),x]));
    if(!candidates.length){openStagePicker();return;}
    if(matchMedia('(hover: none)').matches){stageExpanded=stage.dataset.expanded!=='true';stageOpen(stageExpanded);return;}
    const now=Date.now(),state=engine.state(),current=stageKey(state.projectId,state.sessionId);
    if(now-stageCycleAt>1500||!stageCycle.length){
      stageCycle=[...new Set([...stageRecent,...byId.keys()])].filter(id=>byId.has(id));
      stageCycleIndex=mode==='closed'?-1:stageCycle.indexOf(current);
    }
    stageCycleAt=now;
    let target;
    for(let i=0;i<stageCycle.length;i++){stageCycleIndex=(stageCycleIndex+1)%stageCycle.length;target=byId.get(stageCycle[stageCycleIndex]);if(target)break;}
    if(!target)return;
    const button={dataset:{project:target.p.id,session:target.c.sessionId}};
    stageClickQueue=stageClickQueue.then(()=>openConversation(button)).then(()=>$('stageToggle').focus({preventScroll:true}));
  };
  stage.addEventListener('pointerenter',e=>{if(e.pointerType==='mouse'&&stageCandidates().length){clearTimeout(stageCloseTimer);stageOpen(true);}});
  stage.addEventListener('pointerleave',e=>{if(e.pointerType==='mouse'&&!stageExpanded&&!stage.contains(document.activeElement))stageCloseTimer=setTimeout(()=>stageOpen(false),250);});
  stage.addEventListener('keydown',e=>{if(e.key==='Escape'&&!$('stageShelf').hidden){e.preventDefault();e.stopPropagation();stageExpanded=false;stageOpen(false);$('stageToggle').focus();}});
  document.addEventListener('pointerdown',e=>{if(!stage.contains(e.target)){stageExpanded=false;stageOpen(false);}});
  $('stageAdd').onclick=openStagePicker;
  $('stagePrevious').onclick=()=>{stagePage=Math.max(0,stagePage-1);renderStage();};
  $('stageNext').onclick=()=>{stagePage++;renderStage();};
  let stageViewportWidth=innerWidth;
  window.addEventListener('resize',()=>{if(innerWidth===stageViewportWidth)return;stageViewportWidth=innerWidth;renderStage();if(innerWidth<=850){stageExpanded=false;stageOpen(false);}});
  window.addEventListener('storage',e=>{
    if(e.key==='x056_stage_hidden'){setStageHidden(e.newValue==='true',false);return;}
    if(e.key==='x056_stage_mode'){stageMode=['recent','smart'].includes(e.newValue)?e.newValue:'pinned';document.body.dataset.stageMode=stageMode;stagePage=0;renderStage();return;}
    const assign={'x056_stage_pins':v=>stagePins=v,'x056_stage_recent':v=>stageRecent=v,'x056_recent_dismissed':v=>recentDismissed=v,'x056_stage_dismissed':v=>stageDismissed=v};if(!assign[e.key])return;
    try{const value=JSON.parse(e.newValue||'[]');if(Array.isArray(value)){assign[e.key]([...new Set(value.filter(x=>typeof x==='string'))]);renderStage();refresh();}}catch{}
  });
  // Phones: the stage floats just above everything docked on the composer.
  // Bars there (queue, approvals, delegates) change height on their own, so a
  // size watcher keeps it clear of them, not only a stage re-render.
  let composerWatch=null;
  function placeMobileStage(){
    const composer=document.querySelector('.focus-main .composer-wrap');
    if(composer&&!composerWatch&&window.ResizeObserver){composerWatch=new ResizeObserver(placeMobileStage);composerWatch.observe(composer);}
    if(innerWidth<=850&&composer&&document.body.dataset.chatMode==='page'){const top=composer.getBoundingClientRect().top;document.body.style.setProperty('--mobile-stage-bottom',Math.max(16,innerHeight-top+12)+'px');}
  }
  function renderStage(){
    placeMobileStage();
    const all=cards(),s=engine.state(),byId=new Map(all.map(x=>[stageKey(x.p.id,x.c.sessionId),x]));
    const pinned=stageCandidates(all).sort((a,b)=>compareProjects(a,b)||b.time-a.time||a.k.localeCompare(b.k)),pageSize=Math.max(1,Math.min(7,Math.floor((innerHeight-230)/58)));
    stagePage=Math.min(stagePage,Math.max(0,Math.ceil(pinned.length/pageSize)-1));
    const rows=pinned.slice(stagePage*pageSize,(stagePage+1)*pageSize);
    $('stageCount').textContent=pinned.length||'';$('stageCount').hidden=!pinned.length;
    let caption=$('stageToggleCaption');
    if(!caption){caption=document.createElement('span');caption.id='stageToggleCaption';caption.className='stage-caption';caption.setAttribute('aria-hidden','true');$('stageToggle').append(caption);}
    const lead=pinned.find(x=>x.k===stageRecent[0])||pinned[0];
    caption.hidden=!lead;
    if(lead){const [primary,secondary]=conversationLabels(lead.p,lead.c);caption.innerHTML=`<strong>${esc(primary)}</strong><small>${esc(secondary)}</small>`;}
    $('stageToggle').setAttribute('aria-label',pinned.length?(stageMode==='pinned'?'Pinned conversations':stageMode==='smart'?'Smart conversations':'Recent conversations')+' ('+pinned.length+') · '+(matchMedia('(hover: none)').matches?'Tap to browse':'Click to switch, hover to browse'):'Pin a conversation');
    stage.setAttribute('aria-label',stageMode==='pinned'?'Pinned conversations':stageMode==='smart'?'Smart conversations':'Recent conversations');
    stage.dataset.count=String(pinned.length);stage.dataset.unread=String(pinned.some(x=>x.unread));const visibleIds=new Set(pinned.map(x=>x.k));document.body.dataset.stageCoversRuns=String(!stageHidden&&(stageMode==='recent'||stageMode==='smart'&&all.filter(x=>['running','background'].includes(x.status)).every(x=>visibleIds.has(x.k))));updateStageToggle();
    $('stagePrevious').setAttribute('aria-label','Previous conversations');$('stageNext').setAttribute('aria-label','More conversations');
    $('stagePrevious').hidden=stagePage===0;$('stageNext').hidden=(stagePage+1)*pageSize>=pinned.length;
    const html=rows.map(x=>{
      const title=x.c.title||'Conversation',[primary,secondary]=conversationLabels(x.p,x.c);
      const current=mode!=='closed'&&x.c.sessionId===s.sessionId&&x.p.id===s.projectId;
      const status=statusLabels[x.status]||'Idle';
      return `<div class="stage-item ${current?'current':''}"><${window.rcProjectSpaces?.enabled()?'a href="'+window.rcProjectSpaces.conversationPath(x.p,x.c.sessionId)+'"':'button'} class="stage-conversation ${x.status} ${x.unread?'unread':''}" data-chat-state="${esc(x.status)}" data-project="${esc(x.p.id)}" data-session="${esc(x.c.sessionId)}" aria-label="${esc(primary+' · '+secondary+' · '+(current?'Viewing · ':'')+(x.unread?'Unread · ':'')+status)}" ${current?'aria-current="true"':''}><span class="stage-caption"><strong>${esc(primary)}</strong><small>${esc(secondary)}</small><span class="stage-caption-status">${x.unread?'Unread · ':''}${stageMode==='smart'&&isStagePinned(x.p.id,x.c.sessionId)?'Pinned · ':''}${status}</span></span>${ic(statusGlyph(x.status))}<i class="stage-status" aria-hidden="true"></i></${window.rcProjectSpaces?.enabled()?'a':'button'}><button class="stage-unpin" data-stage-unpin="${esc(stageKey(x.p.id,x.c.sessionId))}" aria-label="${stageMode==='pinned'?'Unpin':'Dismiss'} ${esc(title)}">${ic('x')}</button></div>`;
    }).join('');
    if(html===stageSignature)return;stageSignature=html;const focused=document.activeElement,focus=focused?.dataset.session,unpinFocus=focused?.dataset.stageUnpin;$('stageItems').innerHTML=html;
    $('stageItems').querySelectorAll('[data-session]').forEach(b=>b.onclick=e=>{if(e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();openConversation(b);});
    $('stageItems').querySelectorAll('[data-stage-unpin]').forEach(b=>b.onclick=()=>{const x=byId.get(b.dataset.stageUnpin);if(x){if(stageMode==='pinned')pinStage(x.p.id,x.c.sessionId,false);else dismissStage(x.p.id,x.c.sessionId);}$('stageToggle').focus();});
    if(focus)[...$('stageItems').querySelectorAll('[data-session]')].find(b=>b.dataset.session===focus)?.focus({preventScroll:true});
    if(unpinFocus)[...$('stageItems').querySelectorAll('[data-stage-unpin]')].find(b=>b.dataset.stageUnpin===unpinFocus)?.focus({preventScroll:true});
  }
  const stagePicker=document.createElement('dialog');stagePicker.id='stagePinPicker';stagePicker.className='cr-dialog';stagePicker.setAttribute('aria-label','Pin conversations');
  stagePicker.innerHTML=`<header><div><h2>Pin conversations</h2><p>Keep your shortcuts here. Saved on this browser.</p></div><button class="cr-icon" data-pin-close aria-label="Close pin picker">${ic('x')}</button></header><label class="cr-search">${ic('search')}<input id="stagePinSearch" type="search" placeholder="Find a conversation or project" aria-label="Find conversation to pin"></label><div id="stagePinChoices"></div><footer><span id="stagePinTotal"></span><button class="cr-primary" data-pin-done>Done</button></footer>`;
  document.body.append(stagePicker);stagePicker.querySelector('[data-pin-close]').onclick=()=>stagePicker.close();stagePicker.querySelector('[data-pin-done]').onclick=()=>stagePicker.close();$('stagePinSearch').oninput=()=>{stagePickerLimit=30;renderStagePicker();};
  let stagePickerLimit=30;
  function openStagePicker(){stageExpanded=false;stageOpen(false);stagePickerLimit=30;$('stagePinSearch').value='';renderStagePicker();if(!stagePicker.open)stagePicker.showModal();$('stagePinSearch').focus();}
  function renderStagePicker(){
    const query=$('stagePinSearch').value.trim().toLowerCase(),all=cards().filter(x=>[x.p.name,x.c.title].join(' ').toLowerCase().includes(query));
    all.sort((a,b)=>compareProjects(a,b)||b.time-a.time||a.k.localeCompare(b.k));
    const focus=document.activeElement?.dataset.pinChoice;
    $('stagePinTotal').textContent=stagePins.length+' pinned';
    $('stagePinChoices').innerHTML=all.slice(0,stagePickerLimit).map(x=>{const [primary,secondary]=conversationLabels(x.p,x.c);return `<label class="stage-pin-choice">${stateDot(x.status)}<span><strong>${esc(primary)}</strong><small>${esc(secondary)}</small></span><input type="checkbox" data-pin-choice="${esc(stageKey(x.p.id,x.c.sessionId))}" data-project="${esc(x.p.id)}" data-session="${esc(x.c.sessionId)}" aria-label="Pin ${esc(x.c.title||'conversation')}" ${isStagePinned(x.p.id,x.c.sessionId)?'checked':''}></label>`;}).join('')||'<p class="cr-empty">No matching conversations.</p>';
    if(all.length>stagePickerLimit)$('stagePinChoices').insertAdjacentHTML('beforeend','<button class="cr-text-button" id="stageMoreChoices">Show more conversations</button>');
    $('stagePinChoices').querySelectorAll('[data-pin-choice]').forEach(input=>input.onchange=()=>pinStage(input.dataset.project,input.dataset.session,input.checked));
    if(focus)[...$('stagePinChoices').querySelectorAll('[data-pin-choice]')].find(b=>b.dataset.pinChoice===focus)?.focus({preventScroll:true});
    if($('stageMoreChoices'))$('stageMoreChoices').onclick=()=>{stagePickerLimit+=30;renderStagePicker();};
  }
  // Native cancel handlers also settle confirmation promises and clean up utilities.
  let outsideDialog=null;
  function outsideBounds(dialog,event){const r=dialog.getBoundingClientRect();return event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom;}
  document.addEventListener('pointerdown',e=>{outsideDialog=e.target instanceof HTMLDialogElement&&e.target.open&&outsideBounds(e.target,e)?e.target:null;},true);
  document.addEventListener('click',e=>{
    const dialog=outsideDialog;outsideDialog=null;
    if(dialog&&e.target===dialog&&dialog.open&&outsideBounds(dialog,e)){
      const event=new Event('cancel',{cancelable:true});if(dialog.dispatchEvent(event))dialog.close();
    }
  },true);
  document.addEventListener('keydown',e=>{
    if(e.key!=='Escape'||e.defaultPrevented)return;
    if($('controlMenu')?.matches(':popover-open')){
      e.preventDefault();e.stopImmediatePropagation();$('controlMenu').hidePopover();menuAnchor?.focus();return;
    }
    const dialogs=[...document.querySelectorAll('dialog[open]')];
    const dialog=dialogs[dialogs.length-1];
    if(!dialog)return;
    e.preventDefault();e.stopImmediatePropagation();
    const event=new Event('cancel',{cancelable:true});if(dialog.dispatchEvent(event))dialog.close();
  },true);
  const outcomes = new Map();
  const positions = new Map();
  const compact = n => Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(n || 0);
  const totalTokens = r => r.input + r.output + r.cached + r.cacheWrite;
  const toastElement=$('crToast');
  function toast(message,undo) { const dialogs=[...document.querySelectorAll('dialog[open]')];(dialogs[dialogs.length-1]||(mode==='closed'?shell:main)).append(toastElement);toastElement.textContent=message;if(undo){const button=document.createElement('button');button.className='toast-undo';button.textContent='Undo';button.onclick=()=>{undo();toastElement.hidden=true;};toastElement.append(button);}toastElement.hidden=false;clearTimeout(accountTimer);accountTimer=setTimeout(()=>toastElement.hidden=true,6000); }
  function key() { const s = engine.state(); return s.projectId + '::' + (s.sessionId || ''); }
  function rememberPosition() {
    if (mode === 'closed') return;
    const edge = scroll.getBoundingClientRect().top;
    const nodes = [...$('chat').children];
    const node = nodes.find(n => n.getBoundingClientRect().bottom > edge);
    positions.set(key(), { top:scroll.scrollTop, bottom:scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight<100, node, signature:node?.textContent, offset:node ? node.getBoundingClientRect().top-edge : 0 });
  }
  // "Bottom" is an intent, not a number: the transcript keeps growing for a moment
  // after history lands (markdown, code blocks, images), so the view stays pinned to
  // the end until it stops changing size.
  let pinBottom=null;
  function stickToBottom(){
    if(pinBottom)pinBottom.disconnect();
    scroll.scrollTop=scroll.scrollHeight;
    const started=Date.now();
    pinBottom=new ResizeObserver(()=>{if(Date.now()-started>1500){pinBottom.disconnect();pinBottom=null;return;}scroll.scrollTop=scroll.scrollHeight;});
    pinBottom.observe($('chat'));
    requestAnimationFrame(()=>{scroll.scrollTop=scroll.scrollHeight;});
  }
  scroll.addEventListener('wheel',()=>{if(pinBottom){pinBottom.disconnect();pinBottom=null;}},{passive:true});
  scroll.addEventListener('touchstart',()=>{if(pinBottom){pinBottom.disconnect();pinBottom=null;}},{passive:true});
  function restorePosition() {
    const p = positions.get(key());
    if (!p || p.bottom) { stickToBottom(); return; }
    if(pinBottom){pinBottom.disconnect();pinBottom=null;}
    const node = p.node?.isConnected ? p.node : [...$('chat').children].find(n=>n.textContent===p.signature);
    scroll.scrollTop = node ? scroll.scrollTop + node.getBoundingClientRect().top - scroll.getBoundingClientRect().top - p.offset : p.top;
  }
  function setMode(next) {
    rememberPosition(); mode = next;
    document.dispatchEvent(new CustomEvent('x056:mode',{detail:{mode:next}}));
    document.body.dataset.chatMode = mode;
    main.hidden = mode === 'closed';
    shell.inert = mode === 'page' && !document.body.classList.contains('rc-workspace-ready');
    main.setAttribute('role', 'region');
    main.setAttribute('aria-label', 'Conversation');
    if (mode !== 'closed') restorePosition();
    renderStage();
  }
  function open(remember = true) { if(remember)rememberStage(); if (mode === 'closed') { returnFocus = document.activeElement; setMode('page'); window.rcMotion?.fade(main); requestAnimationFrame(() => { if (!(window.rcFocusPrompt && window.rcFocusPrompt())) $('chatClose').focus(); }); } updateTitle(); }
  function close(preserveRoute=false) { if(!preserveRoute&&window.rcWorkspace?.ready()&&window.rcWorkspace.closeConversation){window.rcWorkspace.closeConversation();return;}if(!preserveRoute&&window.rcProjectSpaces?.enabled() && /^\/work\/.+/.test(location.pathname)) history.replaceState({}, '', '/work'); engine.closePops(); engine.nav(false); setMode('closed'); if (returnFocus?.isConnected) returnFocus.focus(); else $('crBoardTab').focus(); }
  function pageFor(name) { return $('cr'+({board:'Board',accounts:'Accounts',automations:'Automations',artifacts:'Artifacts',planner:'Planner',memory:'Memory'}[name])); }
  function showSection(next,preserveRoute=false) {
    sectionScroll[section] = pageFor(section).scrollTop;
    if(section==='artifacts'&&next!=='artifacts')artifactCleanup();
    close(preserveRoute); engine.nav(false); section = next; projectNav(false);
    ['board','accounts','automations','artifacts','planner','memory'].forEach(name=>pageFor(name).hidden=name!==next);
    ['Board','Accounts','Automations','Artifacts','Planner','Memory'].forEach(name=>$('cr'+name+'Tab').setAttribute('aria-current',next===name.toLowerCase()?'page':'false'));
    if(!window.rcWorkspace?.ready())$('crBreadcrumb').innerHTML='Workspace<span class="crumb-sep">/</span><span>'+({board:'Control room',accounts:'Dashboard',automations:'Automations',artifacts:'Artifact library',planner:'Queue planner',memory:'Memory'}[next])+'</span>';
    if(next==='accounts') { renderAccountsPage(); renderProjectCosts(); loadProjectCosts(); loadAnalytics(); engine.pollAccounts(); }
    else if(next==='automations') { $('cronBtn').click(); loadAutomationAutopilots(); }
    else if(next==='artifacts'){loadArtifacts();}
    else if(next==='memory'){const pid=$('memoryProject').value;$('memoryProject').innerHTML=memoryOptions(pid);memoryConversations();if(!stateUI?.route())loadMemory();}
    else if(next==='planner'){$('plannerProject').innerHTML=workspaceProjectOptions();loadPlanner();}
    else refresh();
    pageFor(next).scrollTop=sectionScroll[next];
    if(!preserveRoute)window.rcWorkspace?.sectionChanged(next);
  }
  function settings(tab='general') { engine.closePops(); if(window.rcWorkspace?.ready()&&window.rcWorkspace.openSettings){window.rcWorkspace.openSettings(tab);return;} settingsTab(tab,preferences); if(!preferences.open) preferences.showModal(); }

  const on = (id, fn) => $(id).addEventListener('click', fn);
  ['crSettings','sidebarSettings','focusSettings'].forEach(id => on(id, () => settings()));
  on('crTheme', e=>themeMenu(e.currentTarget));
  ['crAccountsTab','focusAccounts'].forEach(id => on(id, () => showSection('accounts')));
  ['crHome','crBoardTab','focusHome'].forEach(id => on(id, () => selectProjectScope('')));
  on('focusBack',()=>showSection('board'));
  on('crProjects', () => projectNav(!shell.classList.contains('projects-open')));
  on('crAddProject',()=>{projectNav(false);if(window.rcProjectSpaces?.enabled())window.rcProjectSpaces.newProject();else $('addProjectBtn').click();});
  on('crManageProjects',()=>{projectNav(false);if(window.rcProjectSpaces?.enabled())window.rcProjectSpaces.navigate('/projects');else engine.nav(true);});
  $('crProjectSearch').addEventListener('input',()=>renderProjectNav(cards(),engine.state()));
  projectVeil.addEventListener('click',()=>projectNav(false));
  on('sendAccountChip',()=>openSendAccounts());
  on('crAutomationsTab',()=>showSection('automations')); on('refreshAutomations',()=> { $('cronBtn').click(); loadAutomationAutopilots(); }); on('crNotifications',e=>notificationMenu(e.currentTarget)); on('chatActivity',e=>activityMenu(e.currentTarget)); on('focusSearch', () => $('searchChatsBtn').click());
  ['crNew','focusNew'].forEach(id => on(id, () => { engine.newConversation(selectedProject); open(); }));
  on('chatRefresh', async e => {
    const button=e.currentTarget;button.disabled=true;button.setAttribute('aria-busy','true');rememberPosition();
    try {await engine.refreshConversation();restorePosition();refresh();toast('Conversation refreshed.');}
    catch(err){toast('Could not refresh. '+err.message);}
    finally{button.disabled=false;button.removeAttribute('aria-busy');}
  });
  on('chatClose', close);
  on('chatTerminal', () => engine.toggleTerminal && engine.toggleTerminal());
  on('chatAgentTree', () => engine.toggleAgentTree && engine.toggleAgentTree());
  // On a phone the conversation covers the workspace, so its own hamburger has to
  // reach the Project drawer. The legacy handler behind it opens the old nav.
  $('menuBtn').addEventListener('click', e => { if (window.rcWorkspace?.ready()) { e.stopImmediatePropagation(); e.preventDefault(); $('crProjects').click(); } }, true);

  $('acctChip').addEventListener('click', e => { e.stopImmediatePropagation(); engine.closePops(); showSection('accounts'); }, true);
  $('crSearch').addEventListener('input', () => {recentLimit=10;renderBoard();});
  $('crProjectFilter').addEventListener('change', () => selectProjectScope($('crProjectFilter').value));
  shell.querySelectorAll('[data-filter]').forEach(b => b.addEventListener('click', () => { recentLimit=10;boardFilter = b.dataset.filter; shell.querySelectorAll('[data-filter]').forEach(x => x.classList.toggle('selected', x === b)); renderBoard(); }));
  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || document.querySelector('dialog[open],.ui-veil,.palette-veil') || !document.querySelector('#backdrop').hidden || document.body.classList.contains('nav-open')) return;
    if (!window.rcWorkspace?.ready() && e.key === 'Escape' && shell.classList.contains('projects-open')) { e.preventDefault();projectNav(false);$('crProjects').focus();return; }
    if (!window.rcWorkspace?.ready() && e.key === 'Tab' && shell.classList.contains('projects-open') && innerWidth<=850) {
      const nodes=[$('crProjects'),...$('crProjectNav').querySelectorAll('button,input,a')].filter(n=>!n.disabled),first=nodes[0],last=nodes[nodes.length-1];
      if(e.shiftKey&&(document.activeElement===first||!nodes.includes(document.activeElement))){e.preventDefault();last.focus();}
      else if(!e.shiftKey&&(document.activeElement===last||!nodes.includes(document.activeElement))){e.preventDefault();first.focus();}
    }
    if (e.key === 'Escape' && mode !== 'closed') { e.preventDefault(); close(); }
  });
  function updateTitle() {
    const state=engine.state(),project=state.projects.find(p=>p.id===state.projectId),conversation=project?.conversations?.find(c=>c.sessionId===state.sessionId);
    let label=$('chatProjectName');
    if(!label){label=document.createElement('strong');label.id='chatProjectName';$('projTitle').before(label);}
    label.textContent=project?.kind==='chat'?'Chat':project?.name||'Choose a project';label.title=project?.cwd||'';
    $('projTitle').textContent=conversation?.title||'New conversation';$('projTitle').disabled=!conversation;
    $('projTitle').title=conversation?'Rename conversation: '+conversation.title:'New conversation';
    main.setAttribute('aria-label',conversationLabelText(project,conversation));
    let chip=$('wtChip');
    if(!chip){chip=document.createElement('span');chip.id='wtChip';chip.className='wt-chip';chip.hidden=true;}
    label.append(chip); // on the project line, so a worktree never makes the heading taller
    const wt=conversation?.worktree;chip.hidden=!wt;
    if(wt){chip.textContent=wt.branch;chip.title='Isolated git worktree · branch '+wt.branch+' · '+wt.path;}
  }
  new MutationObserver(() => {
    const state=engine.state(),project=state.projects.find(p=>p.id===state.projectId),conversation=project?.conversations?.find(c=>c.sessionId===state.sessionId);
    if(conversation&&$('projTitle').textContent!==conversation.title) updateTitle();
  }).observe($('projTitle'),{childList:true,characterData:true,subtree:true});
  function cards() {
    const s = engine.state(), out = [];
    for (const p of s.projects) for (const c of p.conversations || []) {
      const k = p.id + '::' + c.sessionId, q = s.questions[c.sessionId], result = outcomes.get(k) || (c.lastOutcome && { ...c.lastOutcome, ts:c.lastOutcome.at });
      const running = !!s.running[p.id]?.[c.sessionId], bg = !running && !!s.background[p.id]?.[c.sessionId];
      if(c.lastMessageAt!==undefined)messageMetadata.set(k,Number(c.lastMessageAt)||0);
      const notification = s.notifications[k];
      const status = q ? 'question' : running ? 'running' : bg ? 'background' : result?.status === 'failed' || !result && notification === 'failed' ? 'failed' : result?.status === 'parked' ? 'parked' : result?.status === 'completed' || notification === 'done' ? 'finished' : 'idle';
      const time=Math.max(messageMetadata.get(k)||0,messageActivity.get(k)||0);
      let draft=false;
      try { draft=!!(localStorage.getItem('x056_draft_'+k)||'').trim(); } catch {}
      out.push({ p, c, k, status, draft, unread: !!notification, stale: !!q?.stale, label: (q?.question ? (q.kind==='attention'?'Needs you: ':'')+q.question : '') || (running || bg ? s.views[k]?.label : result?.reason) || '', time, recentActivity:time||(Number(c.createdAt)||0) });
    }
    return out.sort((a,b) => (Number(new Date(b.time)) || 0) - (Number(new Date(a.time)) || 0));
  }
  const statusLabels = { question:'Needs input', running:'Running', background:'Background work', failed:'Failed', parked:'Parked', finished:'Finished', idle:'Idle' };
  function statusGlyph(status) { return {running:'sparkles',background:'fanout',question:'bell',failed:'x',parked:'history',finished:'chat',idle:'chat'}[status]||'chat'; }
  function stateDot(status) { return `<i class="cr-state-dot" data-chat-state="${esc(status)}" aria-hidden="true"></i>`; }
  function projectNav(open) {
    const narrow=innerWidth<=850;
    document.querySelectorAll('#crWorkspace>.cr-page').forEach(page=>page.inert=open&&narrow||document.body.dataset.chatMode==='page');
    $('conversationSurface').inert=open&&narrow;
    $('crProjectNav').inert=!open&&narrow;
    $('crProjects').setAttribute('aria-expanded',String(open||!narrow));
    shell.classList.toggle('projects-open',open);projectVeil.hidden=!open||!narrow;
    if(open) $('crProjectSearch').focus();
  }
  let projectNavWidth=innerWidth;
  window.addEventListener('resize',()=>{if(innerWidth===projectNavWidth)return;projectNavWidth=innerWidth;projectNav(false);});
  function selectProjectScope(id) {
    if(section!=='board') showSection('board');
    selectedProject=id;recentLimit=10;try{localStorage.setItem('x056_project_scope',id);}catch{}
    projectNav(false);$('crBoard').scrollTop=0;renderBoard();
    document.getElementById('rcCreateFromWork')?.remove();
    if(id&&window.rcProjectSpaces?.enabled()){const b=document.createElement('button');b.id='rcCreateFromWork';b.className='cr-secondary';b.textContent='Create Project from this Work project';b.onclick=()=>window.rcProjectSpaces.createFromWork(id);$('crScopeTitle').parentNode.append(b);}
    $('crScopeTitle').tabIndex=-1;$('crScopeTitle').focus({preventScroll:true});
  }
  function renderProjectNav(all,state) {
    if(window.rcWorkspace?.ready()){window.rcWorkspace.renderNav();return;}
    if(window.rcProjectSpaces?.enabled()) {
      const query=$('crProjectSearch').value.toLowerCase(),spaces=window.rcProjectSpaces.list(),active=decodeURIComponent(location.pathname.split('/')[2]||'');
      const rows=spaces.filter(p=>!p.archivedAt&&p.name.toLowerCase().includes(query));
      const markup=`<a class="cr-project-link" href="/projects" data-space-link>${ic('folder')}<span>All Projects</span><small>${spaces.filter(p=>!p.archivedAt).length}</small></a>`+rows.map(p=>`<a class="cr-project-link ${active===p.id?'selected':''}" href="/projects/${encodeURIComponent(p.id)}/chat" data-space-link aria-current="${active===p.id?'page':'false'}">${ic('folder')}<span>${esc(p.name)}</span><small>${p.members.length}</small></a>`).join('')+'<div class="cr-project-separator"></div><a class="cr-project-link" href="/work" data-space-link>'+ic('menu')+'<span>All Work projects</span></a>'+state.projects.filter(p=>p.kind!=='chat'&&p.name.toLowerCase().includes(query)).map(p=>`<a class="cr-project-link" href="/work/${encodeURIComponent(p.id)}" data-space-link>${ic('menu')}<span>${esc(p.name)}</span><small>${p.conversations?.length||0}</small></a>`).join('');
      if(markup!==projectNavSignature){projectNavSignature=markup;$('crProjectLinks').innerHTML=markup;}
      return;
    }
    const query=$('crProjectSearch').value.toLowerCase(), spaces=window.rcProjectSpaces?.enabled(), navSelection=spaces?(location.pathname==='/projects'?'':location.pathname.startsWith('/projects/')?decodeURIComponent(location.pathname.split('/')[2]):null):selectedProject;
    const html=`<${spaces?'a href="/projects" data-space-link':'button'} class="cr-project-link ${navSelection===''?'selected':''}" data-scope="" aria-current="${navSelection===''?'page':'false'}">${ic('menu')}<span>All projects</span><small>${all.filter(x=>x.p.kind!=='chat'&&(showDismissedProjects||!dismissedProjects.includes(x.p.id))).length}</small></${spaces?'a':'button'}><div class="cr-project-separator"></div>`+state.projects.filter(p=>p.kind!=='chat'&&(showDismissedProjects||!dismissedProjects.includes(p.id))&&p.name.toLowerCase().includes(query)).map(p=>{
      const rows=all.filter(x=>x.p.id===p.id||(spaces&&x.p.parentProjectId===p.id)), attention=rows.filter(x=>['question','failed','parked'].includes(x.status)).length, running=rows.filter(x=>['running','background'].includes(x.status)).length;
      return `<${spaces?'a href="/projects/'+encodeURIComponent(p.id)+'/chat" data-space-link':'button'} class="cr-project-link ${p.id===navSelection?'selected':''} ${dismissedProjects.includes(p.id)?'dismissed':''}" data-scope="${esc(p.id)}" aria-current="${p.id===navSelection?'page':'false'}" title="${esc(p.name)}${dismissedProjects.includes(p.id)?' · Dismissed':''}">${ic('folder')}<span>${esc(p.name)}</span>${attention?`<small class="attention" title="${attention} need attention">${attention}</small>`:running?`<small class="working" title="${running} running">${running}</small>`:`<small>${rows.length}</small>`}</${spaces?'a':'button'}>`;
    }).join('');
    const hiddenCount=state.projects.filter(p=>dismissedProjects.includes(p.id)).length;
    const markup=html+(hiddenCount?`<button id="crDismissedProjects" class="cr-text-button">${showDismissedProjects?'Hide dismissed projects':'Show dismissed projects'} (${hiddenCount})</button>`:'');
    if(markup!==projectNavSignature){projectNavSignature=markup;$('crProjectLinks').innerHTML=markup;$('crProjectLinks').querySelectorAll('[data-scope]').forEach(b=>b.onclick=()=>{if(!spaces)selectProjectScope(b.dataset.scope);});if($('crDismissedProjects'))$('crDismissedProjects').onclick=()=>{showDismissedProjects=!showDismissedProjects;refresh();};}
  }
  function relativeDate(value) { if(!value)return '—';const d=new Date(value), elapsed=Date.now()-d.getTime();if(isNaN(d))return '';if(elapsed<60000)return 'Just now';if(elapsed<3600000)return Math.floor(elapsed/60000)+'m ago';if(elapsed<86400000)return Math.floor(elapsed/3600000)+'h ago';return d.toLocaleDateString(undefined,{month:'short',day:'numeric'}); }
  async function openConversation(button) {
    if (window.rcProjectSpaces?.enabled()) return window.rcProjectSpaces.openConversation(button.dataset.project, button.dataset.session);
    button.disabled=true;
    try {rememberPosition();await engine.select(button.dataset.project,button.dataset.session);engine.markRead();open();restorePosition();renderSendAccounts();}
    catch(e){toast(e.message);}finally{if(button.isConnected)button.disabled=false;}
  }
  function conversationRow(x) {
    const routed = window.rcProjectSpaces?.enabled(), rowTag = routed ? 'a' : 'button', rowLink = routed ? ' href="'+esc(window.rcProjectSpaces.conversationPath(x.p, x.c.sessionId))+'"' : '';
    const [primary,secondary]=conversationLabels(x.p,x.c);
    return `<article class="cr-conversation-row ${x.status}" data-row="${esc(x.c.sessionId)}">${bulkMode?`<input class="bulk-checkbox" type="checkbox" data-bulk-key="${esc(x.k)}" aria-label="Select ${esc(x.c.title||'conversation')}" ${bulkSelection.has(x.k)?'checked':''}>`:''}<${rowTag}${rowLink} class="cr-task" data-project="${esc(x.p.id)}" data-session="${esc(x.c.sessionId)}">${stateDot(x.status)}<span class="cr-row-copy"><span class="cr-row-title" title="${esc(primary)}">${esc(primary)}<small class="cr-row-tags">${esc((conversationMeta[x.k]?.tags||[]).join(' · '))}</small>${x.draft?'<small class="cr-draft-tag">Draft</small>':''}${x.unread?'<i class="cr-unread-dot" title="Unread"></i>':''}</span><span class="cr-row-subtitle" title="${esc(secondary)}">${esc(secondary)}</span></span><span class="cr-status ${x.status}"><i></i>${statusLabels[x.status]}</span><time ${x.time?'datetime="'+new Date(x.time).toISOString()+'" title="Last message: '+esc(new Date(x.time).toLocaleString())+'"':'title="No message timestamp available"'}>${esc(relativeDate(x.time))}</time></${rowTag}><button class="cr-row-menu cr-icon" data-conversation-menu="${esc(x.c.sessionId)}" data-project="${esc(x.p.id)}" aria-label="Actions for ${esc(x.c.title||'conversation')}">${ic('more')}</button><button class="cr-row-pin ${isStagePinned(x.p.id,x.c.sessionId)?'pinned':''}" data-pin-project="${esc(x.p.id)}" data-pin-session="${esc(x.c.sessionId)}" aria-label="${isStagePinned(x.p.id,x.c.sessionId)?'Unpin':'Pin'} ${esc(x.c.title||'conversation')}" aria-pressed="${isStagePinned(x.p.id,x.c.sessionId)}">${ic('pin')}</button>${['finished','idle'].includes(x.status)&&!x.draft?`<button class="cr-recent-dismiss" data-recent-project="${esc(x.p.id)}" data-recent-session="${esc(x.c.sessionId)}" aria-label="${recentDismissed.includes(stageKey(x.p.id,x.c.sessionId))?'Restore':'Dismiss'} ${esc(x.c.title||'conversation')} ${recentDismissed.includes(stageKey(x.p.id,x.c.sessionId))?'to':'from'} recents" title="${recentDismissed.includes(stageKey(x.p.id,x.c.sessionId))?'Restore to recents':'Dismiss from recents'}">${ic(recentDismissed.includes(stageKey(x.p.id,x.c.sessionId))?'history':'x')}</button>`:''}${x.status==='question'?`<button class="cr-dismiss" data-dismiss="${esc(x.c.sessionId)}" data-project="${esc(x.p.id)}" title="Dismiss question without sending a reply" aria-label="Dismiss question for ${esc(x.c.title||'conversation')}">${ic('x')}</button>`:''}${x.status==='failed'?`<button class="cr-dismiss" data-dismiss-failed="${esc(x.c.sessionId)}" data-project="${esc(x.p.id)}" title="Clear the failed mark. The conversation and its history stay." aria-label="Dismiss failure for ${esc(x.c.title||'conversation')}">${ic('x')}</button>`:''}${(['finished','idle'].includes(x.status)&&!x.draft)||x.status==='question'||x.status==='failed'?'':'<span class="cr-row-slot" aria-hidden="true"></span>'}</article>`;
  }
  function renderBoard() {
    const all=cards(),state=engine.state();
    if(selectedProject&&!state.projects.some(p=>p.id===selectedProject)&&state.projects.length)selectedProject='';
    const workspaceView=window.rcWorkspace?.ready() ? location.pathname : '',globalView=['/','/home','/activity'].includes(workspaceView);
    const homeView=workspaceView==='/'||workspaceView==='/home';
    if(homeView&&boardFilter!=='all'){boardFilter='all';shell.querySelectorAll('[data-filter]').forEach(button=>button.classList.toggle('selected',button.dataset.filter==='all'));}
    const scope=all.filter(x=>(globalView||x.p.kind!=='chat')&&(workspaceView!=='/work/unassigned'||!x.c.spaceId)&&(boardFilter==='archived'?conversationMeta[x.k]?.archived:!conversationMeta[x.k]?.archived)&&(showDismissedProjects||!dismissedProjects.includes(x.p.id)||globalView&&['running','background','question'].includes(x.status))&&(globalView||!selectedProject||x.p.id===selectedProject)),project=globalView?undefined:state.projects.find(p=>p.id===selectedProject);
    $('crScopeActions').hidden=!project;
    $('crScopeTitle').textContent=project?.name||'All projects';
    $('crScopeSubtitle').textContent=scope.length+' conversations'+(project?'':' across '+state.projects.filter(p=>p.kind!=='chat'&&(showDismissedProjects||!dismissedProjects.includes(p.id))).length+' projects');
    if(globalView||workspaceView==='/work/unassigned'){
      $('crScopeTitle').textContent=workspaceView==='/activity'?'Activity':workspaceView==='/work/unassigned'?'Unassigned Work':'Home';
      $('crScopeSubtitle').textContent=workspaceView==='/activity'?'Running tasks, requests for input, and recent completions across Projects.':workspaceView==='/work/unassigned'?'Work conversations outside a parent Project.':'Pick up a conversation or start something new.';
    }
    $('crStats').innerHTML=[[scope.filter(x=>['running','background'].includes(x.status)).length,'Running'],[scope.filter(x=>x.status==='question').length,'Needs input'],[scope.filter(x=>x.unread).length,'Unread'],[scope.filter(x=>x.draft).length,'Drafts']].map(([n,t])=>`<div><strong>${n}</strong><span>${t}</span></div>`).join('');
    renderProjectNav(all,state);
    const selector=$('crProjectFilter');selector.innerHTML='<option value="">All projects</option>'+state.projects.filter(p=>p.kind!=='chat').map(p=>`<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');selector.value=selectedProject;
    const query=$('crSearch').value.toLowerCase();
    const filtered=scope.filter(x=>(!query||(x.c.title+' '+x.p.name+' '+x.label+' '+(conversationMeta[x.k]?.tags||[]).join(' ')).toLowerCase().includes(query))&&(boardFilter==='all'||boardFilter==='archived'||boardFilter==='question'&&x.status==='question'||boardFilter==='unread'&&x.unread||boardFilter==='draft'&&x.draft||boardFilter==='active'&&['running','background'].includes(x.status)));

    const draftOnly=boardFilter==='draft';
    // Bot has its own destination. Home keeps only its requests for attention;
    // cards(), notifications, /chat and /activity retain the complete registry.
    const regular=homeView?filtered.filter(x=>!x.p.bot):filtered;
    const unread=draftOnly?[]:regular.filter(x=>x.unread),attention=draftOnly?[]:filtered.filter(x=>homeView&&x.p.bot?needsYou(x,state)||['question','failed','parked'].includes(x.status):!x.unread&&['question','failed','parked'].includes(x.status)),active=draftOnly?[]:regular.filter(x=>!x.unread&&['running','background'].includes(x.status));
    const drafts=regular.filter(x=>x.draft&&(draftOnly||!x.unread&&!['question','failed','parked','running','background'].includes(x.status)));
    const recentCandidates=regular.filter(x=>!x.draft&&!x.unread&&['finished','idle'].includes(x.status)&&(!recentDismissed.includes(stageKey(x.p.id,x.c.sessionId))||query||showDismissedRecents||boardFilter!=='all'));
    const boundedRecents=boardFilter==='all'&&!query&&!showDismissedRecents;
    const cutoff=recentPreferences.days?Date.now()-recentPreferences.days*86400000:0;
    const recent=boundedRecents?recentCandidates.filter(x=>x.recentActivity>=cutoff).slice(0,recentPreferences.max):recentCandidates;
    const olderCount=boundedRecents?recentCandidates.length-recent.length:0;
    const dismissedCount=scope.filter(x=>(!homeView||!x.p.bot)&&['finished','idle'].includes(x.status)&&recentDismissed.includes(stageKey(x.p.id,x.c.sessionId))).length;
    const groups=[['Unread',unread],['Needs attention',attention],['In progress',active],['Drafts',drafts],['Recent conversations',recent.slice(0,recentLimit)]];
    bulkCandidates=groups.flatMap(([,rows])=>rows);renderBulk();
    let html=groups.filter(([,rows])=>rows.length).map(([title,rows])=>`<section class="cr-conversation-group"><header><h2>${title}</h2><span>${title==='Recent conversations'?recent.length:rows.length}</span></header>${rows.map(conversationRow).join('')}</section>`).join('');
    if(!html)html=`<div class="cr-empty">${query?'No conversations match your search.':boardFilter==='question'?'No questions need your input.':boardFilter==='draft'?'No unsent drafts.':'No conversations in this view.'}</div>`;
    if(recent.length>recentLimit)html+=`<button class="cr-load-more" id="crShowMore">Show ${Math.min(20,recent.length-recentLimit)} more conversations <span>${recent.length-recentLimit} remaining</span></button>`;
    if(olderCount)html+=`<button id="crRecentSettings" class="cr-text-button cr-dismissed-toggle">${olderCount} older ${olderCount===1?'conversation':'conversations'} hidden · Change recent settings</button>`;
    if(dismissedCount&&boardFilter==='all'&&!query)html+=`<button id="crDismissedRecents" class="cr-text-button cr-dismissed-toggle">${showDismissedRecents?'Hide dismissed':'Show dismissed'} (${dismissedCount})</button>`;
    if(html!==boardSignature){
      boardSignature=html;
      const focused=document.activeElement?.closest('.cr-conversation-row')?.dataset.row,moreFocused=document.activeElement?.id==='crShowMore';
      $('crLanes').innerHTML=html;
      if(focused)([...$('crLanes').querySelectorAll('.cr-task')].find(n=>n.dataset.session===focused)||shell.querySelector('[data-filter="question"]')).focus({preventScroll:true});
      if(moreFocused)($('crShowMore')||$('crLanes').querySelector('.cr-task:last-child'))?.focus({preventScroll:true});
      $('crLanes').querySelectorAll('[data-bulk-key]').forEach(box=>box.onchange=()=>{box.checked?bulkSelection.add(box.dataset.bulkKey):bulkSelection.delete(box.dataset.bulkKey);renderBulk();});
      $('crLanes').querySelectorAll('.cr-task').forEach(b=>b.onclick=e=>{if(b.tagName==='A'&&(e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||e.button!==0))return;e.preventDefault();openConversation(b);});
      $('crLanes').querySelectorAll('[data-recent-session]').forEach(b=>b.onclick=()=>{const pid=b.dataset.recentProject,sid=b.dataset.recentSession;if(recentDismissed.includes(stageKey(pid,sid)))restoreRecent(pid,sid);else dismissRecent(pid,sid);});
      if($('crDismissedRecents'))$('crDismissedRecents').onclick=()=>{showDismissedRecents=!showDismissedRecents;renderBoard();};
      if($('crRecentSettings'))$('crRecentSettings').onclick=()=>{settings('general');requestAnimationFrame(()=>{$('recentActivityWindow')?.focus();$('recentActivityWindow')?.scrollIntoView({block:'center'});});};
      $('crLanes').querySelectorAll('[data-pin-session]').forEach(b=>b.onclick=()=>pinStage(b.dataset.pinProject,b.dataset.pinSession,!isStagePinned(b.dataset.pinProject,b.dataset.pinSession)));
      $('crLanes').querySelectorAll('[data-dismiss-failed]').forEach(b=>b.onclick=async()=>{b.disabled=true;const pid=b.dataset.project,sid=b.dataset.dismissFailed;try{await json('/api/conversations/outcome/dismiss',{projectId:pid,sessionId:sid});outcomes.delete(pid+'::'+sid);engine.setConversationUnread(pid,sid,false);toast('Failure dismissed. The conversation stays.');refresh();}catch(e){toast(e.message);b.disabled=false;}});
      $('crLanes').querySelectorAll('[data-dismiss]').forEach(b=>b.onclick=async()=>{b.disabled=true;try{await engine.dismissQuestion(b.dataset.project,b.dataset.dismiss);toast('Question dismissed. No reply sent.');refresh();}catch(e){toast(e.message);b.disabled=false;}});
      if($('crShowMore'))$('crShowMore').onclick=()=>{recentLimit+=20;renderBoard();};
    }
    updateTitle();renderSendAccounts();if(section==='accounts'){renderProjectCosts();loadProjectCosts();}renderRuns();renderStage();
  }
  let costSnapshot=null,costError='',costBusy=false,costUpdated=0,costSignature='',costRequest=null;
  const costDialog=document.createElement('dialog');costDialog.className='cr-dialog';costDialog.id='projectCostDetails';costDialog.setAttribute('aria-label','Project cost estimates');document.body.append(costDialog);
  const fxReference={rate:17880,date:'7 October 2026',source:'https://www.bi.go.id/id/statistik/informasi-kurs/jisdor/default.aspx'};
  const rupiah=n=>new Intl.NumberFormat('id-ID',{style:'currency',currency:'IDR',maximumFractionDigits:0}).format((n||0)*fxReference.rate);
  const money=n=>new Intl.NumberFormat(undefined,{style:'currency',currency:'USD',maximumFractionDigits:2}).format(n||0);
  function archivedUsageNote(row){
    const count=row?.archivedRecords||0;if(!count)return '';
    const dates=[...new Set((row.archiveDates||[]).map(value=>{const date=new Date(value);return Number.isNaN(date.getTime())?'':date.toISOString().slice(0,10);}).filter(Boolean))].sort();
    const format=value=>new Date(value+'T00:00:00Z').toLocaleDateString(undefined,{day:'numeric',month:'long',year:'numeric',timeZone:'UTC'});
    const asOf=dates.length?format(dates[0])+(dates.length>1?'–'+format(dates.at(-1)):''):'';
    return count+' archived usage '+(count===1?'record':'records')+'. Saved usage'+(asOf?' as of '+asOf:'')+'; later missing activity is not included.';
  }
  function costRows(){
    if(window.rcProjectSpaces?.enabled()&&costSnapshot?.projectSpaces)return costSnapshot.projectSpaces;
    const projects=engine.state().projects, rows=costSnapshot?.projects||[], chats=rows.filter(row=>projects.find(p=>p.id===row.projectId)?.kind==='chat');
    if(!chats.length)return rows;
    const grouped={...chats[0],projectId:'__chats__',projectName:'Chat',projectIds:chats.map(p=>p.projectId),usage:{},cost:{usd:0,unpriced:[]}};
    for(const key of ['conversations','agentCount','agentUsd','missing','unstarted','archivedRecords'])grouped[key]=chats.reduce((n,p)=>n+(p[key]||0),0);
    grouped.archiveDates=[...new Set(chats.flatMap(p=>p.archiveDates||[]))].sort();
    for(const key of ['input','output','cacheRead','cacheWrite'])grouped.usage[key]=chats.reduce((n,p)=>n+(p.usage[key]||0),0);
    grouped.cost.usd=chats.reduce((n,p)=>n+p.cost.usd,0);grouped.cost.unpriced=[...new Set(chats.flatMap(p=>p.cost.unpriced))];grouped.partial=chats.some(p=>p.partial);
    return [...rows.filter(p=>!grouped.projectIds.includes(p.projectId)),grouped];
  }
  function renderProjectCosts(){
    if(!$('crProjectCosts'))return;
    const rows=costRows(),usd=rows.reduce((n,p)=>n+p.cost.usd,0),tokens=rows.reduce((n,p)=>n+p.usage.input+p.usage.output+p.usage.cacheRead+p.usage.cacheWrite,0);
    const partial=rows.some(p=>p.partial),unknown=[...new Set(rows.flatMap(p=>p.cost.unpriced))],missing=rows.reduce((n,p)=>n+p.missing,0),unstarted=rows.reduce((n,p)=>n+(p.unstarted||0),0);
    const archiveNote=archivedUsageNote({archivedRecords:rows.reduce((n,p)=>n+(p.archivedRecords||0),0),archiveDates:rows.flatMap(p=>p.archiveDates||[])});
    const markup=`<div><span class="cr-eyebrow">PROJECT COST ESTIMATE</span><div class="cr-cost-value">${costSnapshot?'≈ '+money(usd):'—'}${costSnapshot?'<span class="cr-cost-idr">≈ '+rupiah(usd)+'</span>':''}<small>${costSnapshot?compact(tokens)+' recorded tokens':'Loading recorded usage…'}</small></div><p>${costError?esc(costError):partial?'Scanning transcripts · totals are still updating':unknown.length?'Some models are unpriced':missing?'Some conversations are missing transcripts':unstarted?'Some conversations were never started':'Current standard API rates · includes subagents'}</p>${archiveNote?'<p>'+esc(archiveNote)+'</p>':''}</div><button class="cr-secondary" id="crCostDetails">${costError?'Retry':'View breakdown'} ${ic('right')}</button>`;
    if(markup===costSignature)return;costSignature=markup;$('crProjectCosts').innerHTML=markup;
    $('crCostDetails').onclick=()=>{if(costError){loadProjectCosts(true);return;}renderCostDetails();costDialog.showModal();};
  }
  let costFilter=null;
  costDialog.addEventListener('close',()=>{costFilter=null;});
  function renderCostDetails(){
    const all=costRows(),rows=costFilter?all.filter(p=>p.projectId===costFilter):all,max=Math.max(0.01,...rows.map(p=>p.cost.usd));
    const scope=costFilter?rows[0]?.projectName:null;
    const scrollTop=costDialog.querySelector('.cost-breakdown')?.scrollTop||0, expanded=new Set([...costDialog.querySelectorAll('details[open]')].map(d=>d.dataset.project));
    costDialog.innerHTML=`<header><div><h2>${scope?esc(scope)+' · cost breakdown':'Project cost estimates'}</h2><p>${scope?'This Project\u2019s Chat and Work conversations · Recorded lifetime usage':window.rcProjectSpaces?.enabled()?'Conversation lifetime usage under current primary membership · References excluded':'All projects · Recorded usage'}</p></div><button class="cr-icon" data-cost-close aria-label="Close cost breakdown">${ic('x')}</button></header><div class="cost-breakdown">${rows.map(p=>`<details class="cost-project" data-project="${esc(p.projectId)}" ${expanded.has(p.projectId)?'open':''}><summary><span><strong>${esc(p.projectName)}</strong><small>${p.conversations} conversations · ${p.agentCount} agents${p.partial?' · Updating':''}${p.missing?' · Missing transcripts':''}${p.unstarted?' · '+p.unstarted+' not started':''}</small></span><strong>≈ ${money(p.cost.usd)}<small>≈ ${rupiah(p.cost.usd)}</small></strong></summary><div class="cost-bar" role="img" aria-label="${esc(p.projectName)}: ${money(p.cost.usd)}"><i style="width:${p.cost.usd/max*100}%"></i></div><p class="cost-agent-note">Includes ${money(p.agentUsd)} (≈ ${rupiah(p.agentUsd)}) from subagents${p.cost.unpriced.length?' · Unpriced: '+esc(p.cost.unpriced.join(', ')):''}</p>${p.archivedRecords?'<p class="cost-agent-note">'+esc(archivedUsageNote(p))+'</p>':''}<div class="cost-conversations">${(costSnapshot?.conversations||[]).filter(c=>p.conversationKeys?p.conversationKeys.includes(JSON.stringify([c.projectId,c.sessionId])):(p.projectIds||[p.projectId]).includes(c.projectId)).sort((a,b)=>b.cost.usd-a.cost.usd).map(c=>`<div><span>${esc(c.title)}<small>${compact(c.usage.input+c.usage.output+c.usage.cacheRead+c.usage.cacheWrite)} tokens${c.partial?' · Scanning':''}${c.missing?' · Missing transcript data':''}${c.unstarted?' · Not started':''}${c.cost.unpriced.length?' · Unpriced usage':''}${c.archivedRecords?' · '+esc(archivedUsageNote(c)):''}</small></span><strong>${(c.missing||c.unstarted)&&!c.size&&!c.archivedRecords?'—':'≈ '+money(c.cost.usd)+'<small>≈ '+rupiah(c.cost.usd)+'</small>'}</strong></div>`).join('')}</div></details>`).join('')||'<p class="cr-empty">No project usage recorded yet.</p>'}</div><footer class="cost-footer"><p><a href="${fxReference.source}" target="_blank" rel="noopener">Bank Indonesia JISDOR</a>: 1 USD = ${rupiah(1)} · ${fxReference.date}. IDR amounts are estimates at this reference rate.<br>${esc(costSnapshot?.pricing?.basis||'All recorded usage is valued at current standard API rates; this is not a historical invoice.')}<br>Rates checked ${esc(costSnapshot?.pricing?.date||'—')}. <a href="https://developers.openai.com/api/docs/models" target="_blank" rel="noopener">OpenAI rates</a> · <a href="https://platform.claude.com/docs/en/about-claude/pricing" target="_blank" rel="noopener">Claude rates</a></p><button class="cr-secondary" data-cost-refresh ${costBusy?'disabled':''}>Refresh</button></footer>`;
    costDialog.querySelector('.cost-breakdown').scrollTop=scrollTop;
    costDialog.querySelector('[data-cost-close]').onclick=()=>costDialog.close();
    costDialog.querySelector('[data-cost-refresh]').onclick=()=>loadProjectCosts(true);
  }
  function loadProjectCosts(force=false){
    if(costBusy)return costRequest;if(!force&&Date.now()-costUpdated<30000)return Promise.resolve();costBusy=true;
    costRequest=(async()=>{
      try{costSnapshot=await json('/api/usage/all?budgetMs=250');costError='';costUpdated=Date.now();}
      catch(e){costError='Could not load cost estimates. '+e.message;costUpdated=Date.now();}
      finally{costBusy=false;renderProjectCosts();if(costDialog.open)renderCostDetails();document.dispatchEvent(new CustomEvent('x056:costs'));}
      if(costSnapshot?.pendingBytes&&!costError)setTimeout(()=>{if(!document.hidden&&(section==='accounts'||costDialog.open||document.getElementById('rcOverviewCost')))loadProjectCosts(true);},3000);
    })();return costRequest;
  }
  setInterval(()=>{if(!document.hidden&&section==='board')loadProjectCosts();},30000);
  const runningDialog=document.createElement('dialog');runningDialog.id='runningConversations';runningDialog.className='cr-dialog';runningDialog.setAttribute('aria-label','Running conversations');
  runningDialog.innerHTML=`<header><div><h2>Running conversations</h2><p id="runningSummary"></p></div><button class="cr-icon" data-running-close aria-label="Close running conversations">${ic('x')}</button></header><label class="cr-search">${ic('search')}<input id="runningSearch" type="search" placeholder="Find a conversation or project" aria-label="Find running conversation"></label><div id="runningGroups"></div>`;document.body.append(runningDialog);
  runningDialog.querySelector('[data-running-close]').onclick=()=>runningDialog.close();$('runningSearch').oninput=()=>renderRunningList();
  let runningSignature='',runningListSignature='';
  function runningRows(){const s=engine.state();return cards().filter(x=>(s.running[x.p.id]?.[x.c.sessionId]||s.background[x.p.id]?.[x.c.sessionId])&&!(x.p.id===s.projectId&&x.c.sessionId===s.sessionId)).map(x=>({...x,status:s.running[x.p.id]?.[x.c.sessionId]?'running':'background'}));}
  function activitySummary(label){if(!label)return 'Working';if(/^(Running:|Bash|Shell)/i.test(label))return 'Running a command';if(/edit|patch|writing/i.test(label))return 'Editing files';if(/search/i.test(label))return 'Searching';if(/agent|delegat/i.test(label))return 'Working with agents';if(/read|view/i.test(label))return 'Reading';return 'Working';}
  function renderRuns(){
    const rows=runningRows(),projects=new Set(rows.map(x=>x.p.id)),background=rows.filter(x=>x.status==='background').length;
    const html=rows.length?`<button id="runningSummaryButton" class="running-summary-button" aria-haspopup="dialog"><span class="running-indicator"></span><strong>${rows.length} other ${rows.length===1?'conversation':'conversations'} running</strong><span>${projects.size} ${projects.size===1?'project':'projects'}</span>${ic('up')}</button>`:'';
    if(html!==runningSignature){runningSignature=html;$('otherRuns').innerHTML=html;if($('runningSummaryButton'))$('runningSummaryButton').onclick=()=>{renderRunningList();runningDialog.showModal();};}
    if(runningDialog.open)renderRunningList();
    renderStage();
  }
  function renderRunningList(){
    const all=runningRows(),q=$('runningSearch').value.trim().toLowerCase(),rows=all.filter(x=>[x.p.name,x.c.title].join(' ').toLowerCase().includes(q));
    $('runningSummary').textContent=all.length+' conversations across '+new Set(all.map(x=>x.p.id)).size+' projects';
    const groups=new Map();for(const x of rows){if(!groups.has(x.p.id))groups.set(x.p.id,{project:x.p,rows:[]});groups.get(x.p.id).rows.push(x);}
    const html=[...groups.values()].map(g=>`<section class="running-group"><header>${ic('folder')}<h3>${esc(g.project.name)}</h3><small>${g.rows.length}</small></header>${g.rows.map(x=>`<button class="running-conversation" data-project="${esc(x.p.id)}" data-session="${esc(x.c.sessionId)}"><span><strong>${esc(x.c.title||'Conversation')}</strong><small>${x.status==='background'?'Background work':activitySummary(x.label)}</small></span><span class="agent-status ${x.status}">${x.status==='background'?'Background':'Running'}</span>${ic('right')}</button>`).join('')}</section>`).join('')||'<div class="agent-empty">'+(all.length?'No matching conversations.':'No other conversations are running.')+'</div>';
    if(html===runningListSignature)return;runningListSignature=html;const focus=document.activeElement?.dataset.session;$('runningGroups').innerHTML=html;
    $('runningGroups').querySelectorAll('[data-session]').forEach(b=>b.onclick=()=>{runningDialog.close();openConversation(b);});
    if(focus)[...$('runningGroups').querySelectorAll('[data-session]')].find(b=>b.dataset.session===focus)?.focus({preventScroll:true});
  }
  function accountName(a) { return a ? a.label || (a.displayName !== a.name && a.displayName) || a.email || (a.provider==='codex'?'ChatGPT account':'Claude account') : 'Checking account…'; }
  function providerName(p) { return p==='codex'?'ChatGPT':'Claude'; }
  function effortName(effort) { return effort ? ({low:'Low',medium:'Medium',high:'High',xhigh:'Extra high',max:'Max',ultra:'Ultra',persistent:'Persistent'}[effort]||effort) : 'Auto effort'; }
  // The server's state is the router's own verdict (stored limit, exhausted
  // window, credits policy, quota override), so the panel never re-derives it.
  const limitDate=ms=>new Date(ms).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
  function limitNote(a) {
    if(a.paused||a.state?.kind!=='limited')return '';
    const u=a.state.until?a.state.until*1000:0;
    if(!u)return 'Limit reached';
    return a.state.estimated?'Limit reached · retrying after '+limitDate(u):'Limit reached · resets '+limitDate(u);
  }
  function accountStatus(a) { return a.state?.kind==='unauthenticated'?(a.signingIn?'Signing in':'Signed out'):a.paused?'Paused':a.state?.kind==='limited'?'Resting':a.state?.kind==='ok'?'Ready':'Not checked yet'; }
  function identity(a) { return `<span class="cr-account-avatar ${esc(a.provider)}">${a.provider==='codex'?'G':'C'}</span><span class="identity-copy"><strong>${esc(accountName(a))}</strong><small>${esc(a.email || providerName(a.provider))}</small></span>`; }
  // How much of an account's binding (fullest) usage window is used, as a level
  // the meter and the chip's dot share: ok < 50, mid 50-80, high > 80, limit
  // when the account cannot take a turn, unknown when nothing was reported.
  function accountLevel(a) {
    if(!a)return {level:'unknown',text:'Usage not checked'};
    if(a.paused)return {level:'off',text:'Paused'};
    if(a.state?.kind==='unauthenticated')return {level:'off',text:'Needs login'};
    const scale=a.provider==='codex'?100:1, now=Date.now();
    const resetOf=w=>{const t=typeof w?.resetsAt==='number'?w.resetsAt*1000:Date.parse(w?.resetsAt);return Number.isFinite(t)?t:null;};
    // The binding window is the fuller of the 5-hour and weekly ones; a model-scoped
    // window counts only when neither was reported.
    const qw=quotaWindows(a), main=[qw.five,qw.seven].filter(Boolean);
    const windows=(main.length?main:qw.all).filter(w=>{const r=resetOf(w);return r==null||r>now;});
    const bind=windows.reduce((m,w)=>!m||w.utilization>m.utilization?w:m,null);
    const at=t=>new Date(t).toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'})+(new Date(t).toDateString()===new Date().toDateString()?'':' '+new Date(t).toLocaleDateString(undefined,{month:'short',day:'numeric'}));
    if(a.state?.kind==='limited'){
      const until=a.state.until?a.state.until*1000:bind?resetOf(bind):null;
      return {level:'limit',pct:100,text:'Limit reached'+(until&&until>now?' · resets '+at(until):'')};
    }
    if(!bind)return {level:'unknown',text:a.quotaError?'Usage temporarily unavailable':'Usage not checked'};
    const pct=Math.max(0,Math.min(100,Math.round(bind.utilization*scale)));
    const label=/^5[ -]hour$/i.test(bind.label)?'5-hour':/^7[ -]day$/i.test(bind.label)?'weekly':String(bind.label||'usage').toLowerCase();
    return {level:pct>80?'high':pct>=50?'mid':'ok',pct,text:`${pct}% of the ${label} limit used`+(a.quotaStale?' · cached':'')};
  }
  const LEVEL_WORD={ok:'Plenty left',mid:'Over half used',high:'Nearly used up',limit:'Limit reached',unknown:'Usage not checked',off:'Unavailable'};
  function accountMeter(lv) {
    const pct=lv.pct??0;
    return `<span class="acct-usage" data-level="${lv.level}"><span class="acct-pct">${lv.level==='unknown'||lv.level==='off'?'—':lv.level==='limit'?'100%':pct+'%'}</span><span class="acct-meter" aria-hidden="true"><i style="width:${lv.level==='unknown'||lv.level==='off'?0:pct}%"></i></span></span>`;
  }
  function placeSendAccounts() {
    if(!sendAccounts.open)return;
    const chip=$('sendAccountChip').getBoundingClientRect(), w=Math.min(400,innerWidth-24);
    if(innerWidth<=720){sendAccounts.style.left='';sendAccounts.style.bottom='';sendAccounts.style.maxHeight=Math.round(innerHeight*.8)+'px';return;}
    sendAccounts.style.left=Math.max(12,Math.min(chip.right-w,innerWidth-w-12))+'px';
    sendAccounts.style.bottom=(innerHeight-chip.top+8)+'px';
    sendAccounts.style.maxHeight=Math.max(200,chip.top-22)+'px';
  }
  function openSendAccounts(open) {
    if(open===undefined)open=!sendAccounts.open;
    if(!open){if(sendAccounts.open)sendAccounts.close();return;}
    selectedSendAccount='';sendAccountSignature='';renderSendAccounts(true);
    sendAccounts.show();$('sendAccountChip').setAttribute('aria-expanded','true');
    document.dispatchEvent(new CustomEvent('x056:composer-menu'));
    placeSendAccounts();
    (sendAccounts.querySelector('.acct-row[aria-checked=true]:not(:disabled)')||sendAccounts.querySelector('.acct-row:not(:disabled)')||sendAccounts.querySelector('button'))?.focus({preventScroll:true});
  }
  function renderSendAccounts(force=false) {
    const s=engine.state(), pool=s.accounts.filter(a=>a.provider===s.provider), preview=routeCache.get(routeKey(s)), chosen=s.sessionId?preview?.selected:s.composerAccount, next=chosen?pool.find(a=>a.name===chosen):preview?null:pool.find(a=>a.nextUp&&available(a));
    loadRoutePreview(s);
    const isRunning=!!s.running[s.projectId]?.[s.sessionId], running=pool.find(a=>a.name===s.runningAccount);
    const nextLv=next?accountLevel(next):null;
    const chip=ic('user')+`<span>${isRunning?'Next message':'Send with'} <strong>${esc(next?accountName(next):'No available account')}</strong></span>${nextLv?`<i class="acct-dot" data-level="${nextLv.level}" aria-hidden="true"></i>`:''}<small>${esc(next?.email || providerName(s.provider))}</small>`+ic('down');
    if($('sendAccountChip').innerHTML!==chip) $('sendAccountChip').innerHTML=chip;
    $('sendAccountChip').title='Choose the account for the next message'+(nextLv?' · '+nextLv.text:'');
    $('runningAccountLabel').hidden=!isRunning;
    $('runningAccountLabel').textContent=isRunning?'Working with '+[s.model||'Auto model',effortName(s.effort),providerName(s.provider),accountName(running)].join(' · '):'';
    if((!sendAccounts.open&&!force)||pickerBusy)return;
    const row=a=>{
      const lv=accountLevel(a), ok=available(a), name=accountName(a), plan=a.quota?.planType||a.plan;
      const label=name+(a.email&&a.email!==name?' · '+a.email:'');
      const tags=[a.name===s.runningAccount&&isRunning?'running this turn':''].filter(Boolean);
      const desc=[plan?String(plan).replace(/^./,c=>c.toUpperCase()):'',lv.text].filter(Boolean).join(' · ')+(tags.length?' · '+tags.join(' · '):'');
      const canSwitch=isRunning&&s.runningAccount&&ok&&a.name!==s.runningAccount;
      return `<div class="acct-line${canSwitch?' has-switch':''}" role="none"><button type="button" class="acct-row" role="menuitemradio" data-send-next="${esc(a.name)}" aria-checked="${a.name===next?.name}" ${ok?'':'disabled aria-disabled="true"'} aria-label="${esc(label)}: ${esc(lv.text)}">
        <svg class="ic hi-check" aria-hidden="true"><use href="#i-check"/></svg><span class="acct-row-t"><span class="acct-name"><b${/\s/.test(name)?'':' class="acct-token"'}>${esc(name)}</b>${a.email&&a.email!==name?`<span class="acct-email">${esc(a.email)}</span>`:''}</span><small>${esc(desc)}</small></span>${accountMeter(lv)}</button>${canSwitch?`<button type="button" class="acct-switch" data-switch-turn="${esc(a.name)}" title="Resume the running turn on ${esc(name)}">Switch now</button>`:''}</div>`;
    };
    const html=`<div class="helper-head">Send with account <span class="helper-hint" title="A conversation keeps its provider">${ic('lock')}${esc(providerName(s.provider))}</span></div>
      ${isRunning?`<p class="acct-running">${ic('repeat')}<span>Running with <strong>${esc(accountName(running))}</strong></span></p>`:''}
      <div class="send-account-list" role="menu" aria-label="${providerName(s.provider)} accounts">${pool.map(row).join('')||'<p class="acct-note">No accounts connected for this provider.</p>'}</div>
      <p class="acct-note">Applies to this conversation’s next turn. When this account hits its limit, the turn fails over to the next one.</p>
      <div id="pickerError" class="cr-error" role="alert"></div>
      <div class="acct-foot"><button type="button" class="acct-link" data-add-account>Add account</button><button type="button" class="acct-link" data-manage-accounts>Routing &amp; locks</button></div>`;
    if(html===sendAccountSignature&&!force)return;
    sendAccountSignature=html;
    const f=document.activeElement, fk=f&&sendAccounts.contains(f)?(f.dataset.sendNext?['send-next',f.dataset.sendNext]:f.dataset.switchTurn?['switch-turn',f.dataset.switchTurn]:null):null, oldScroll=sendAccounts.querySelector('.send-account-list')?.scrollTop||0;
    sendAccounts.innerHTML=html;
    sendAccounts.querySelector('.send-account-list').scrollTop=oldScroll;
    if(fk) sendAccounts.querySelector(`[data-${fk[0]}="${CSS.escape(fk[1])}"]`)?.focus({preventScroll:true});
    sendAccounts.querySelector('[data-add-account]').onclick=()=>{sendAccounts.close();$('addAcctBtn').click();};
    sendAccounts.querySelector('[data-manage-accounts]').onclick=()=>{sendAccounts.close();if(s.sessionId)showRouting(s);else showSection('accounts');};
    const choose=async(name,switching)=>{
      // Recheck current state: the popover may have stayed open across a completed turn.
      const state=engine.state(), selected=state.accounts.find(a=>a.name===name&&a.provider===s.provider);
      if(!selected||!available(selected)||state.provider!==s.provider) { renderSendAccounts(true);return; }
      selectedSendAccount=name;
      let failure='';pickerBusy=true; sendAccounts.setAttribute('aria-busy','true'); sendAccounts.querySelectorAll('button').forEach(b=>b.disabled=true);
      try {
        if(switching)await json('/api/switch',{projectId:s.projectId,sessionId:s.sessionId,account:selected.name});
        else if(s.sessionId)await json('/api/routing/conversation',{projectId:s.projectId,sessionId:s.sessionId,nextAccount:selected.name});
        else engine.setComposerAccount(selected.name);
        routeCache.delete(routeKey(s));await loadRoutePreview(s,true);
        await engine.pollAccounts(); sendAccounts.close(); toast(switching?'Switching this turn to '+accountName(selected)+'…':'Next turn prefers '+accountName(selected)+'.');
      } catch(e) { failure=e.message; }
      finally {pickerBusy=false;sendAccounts.removeAttribute('aria-busy');renderSendAccounts(true);if(failure)$('pickerError').textContent=failure;placeSendAccounts();}
    };
    sendAccounts.querySelectorAll('[data-send-next]').forEach(b=>b.onclick=()=>{if(b.getAttribute('aria-checked')==='true'){sendAccounts.close();return;}choose(b.dataset.sendNext,false);});
    sendAccounts.querySelectorAll('[data-switch-turn]').forEach(b=>b.onclick=()=>choose(b.dataset.switchTurn,true));
    placeSendAccounts();
  }
  const baseTitle=document.title;
  // Needs you: an open question, or an urgent notice not yet read.
  const needsYou=(x,s)=>x.status==='question'&&!x.stale||x.unread&&(s.notices?.[x.k]?.notice?.tier==='urgent'||s.notices?.[x.k]?.notice?.category==='needs_you');
  const hiddenBotNotice=(x,s)=>!needsYou(x,s)&&!['question','failed','parked'].includes(x.status)&&(s.notices?.[x.k]?.notice?.screenSuppressed||x.p.bot);
  function refresh() { const s=engine.state(),all=cards(),count=all.filter(x=>(x.unread||x.status==='question'&&!x.stale)&&!hiddenBotNotice(x,s)).length+(s.restartNotice?1:0),urgent=all.filter(x=>needsYou(x,s)).length;$('crNotifications').setAttribute('aria-label','Notifications'+(count?' ('+count+' unread)':''));$('crNotifications').dataset.unread=count?String(count):'';
    document.title=(urgent?'('+urgent+') ':'')+baseTitle;
    try{if(navigator.setAppBadge){if(count)navigator.setAppBadge(count).catch(()=>{});else navigator.clearAppBadge().catch(()=>{});}}catch{}document.dispatchEvent(new CustomEvent('x056:state')); clearTimeout(renderTimer); renderTimer = setTimeout(() => { renderBoard(); if (section === 'accounts') renderAccountRows(); }, 60); }
  document.addEventListener('x056:draft-changed',refresh);
  async function json(url, body) { const res = await engine.api(url, body === undefined ? undefined : { method:'POST', body:JSON.stringify(body) }); const data = await res.json(); if (!res.ok) throw new Error(data.message || 'Request failed'); return data; }
  function event(kind, data) {
    document.dispatchEvent(new CustomEvent('x056:event',{detail:{kind,data}}));
    if(kind==='state_changed'||kind==='state_conflict'){stateUI?.changed(data);if(kind==='state_changed')return;}
    if(kind==='memory_warning'&&data.projectId===engine.state().projectId&&data.sessionId===engine.state().sessionId)toast(data.message);
    if(section==='memory'&&['memory_context','session_done'].includes(kind)&&!memorySelection.size)loadMemory();
    if(kind==='assistant_text'&&data.projectId&&data.sessionId)messageActivity.set(data.projectId+'::'+data.sessionId,Date.parse(data.ts)||Date.now());
    if (['session_done','conversation_settled','session_error','turn_orphaned'].includes(kind) && !data.completionPending) outcomes.set(data.projectId + '::' + data.sessionId, { status:['session_done','conversation_settled'].includes(kind) ? data.status : 'failed', reason:data.reason || data.message, ts:data.ts || Date.now() });
    if (kind === 'session_started') outcomes.delete(data.projectId + '::' + data.sessionId);
    refresh();
    if(section==='automations'&&['autopilot','queue','session_started','session_done','session_error','project_removed'].includes(kind))loadAutomationAutopilots();
    if (section === 'accounts' && ['session_done','accounts'].includes(kind)) loadAnalytics();
    if (section==='planner'&&kind==='queue')loadPlanner();
  }
  let automationBusy=false,automationAgain=false;
  async function loadAutomationAutopilots(){
    loadAutomationWork();
    if(automationBusy){automationAgain=true;return;}automationBusy=true;
    const host=$('automationAutopilots');
    try{
      const data=await json('/api/autopilot'),projects=engine.state().projects,all=cards();
      host.innerHTML='<header class="automation-section-heading"><h2>Conversation autopilots</h2><span>'+Object.keys(data).length+' enabled</span></header>'+Object.entries(data).map(([sid,ap])=>{
        const project=projects.find(p=>p.id===ap.projectId),conversation=project?.conversations?.find(c=>c.sessionId===sid),card=all.find(x=>x.c.sessionId===sid&&x.p.id===ap.projectId),status=ap.paused?'Paused: '+(ap.pauseReason||'Review required'):card&&['running','background'].includes(card.status)?'Running':'Waiting for next turn';
        const [primary,secondary]=conversationLabels(project,conversation);
        return `<article class="automation-ap-row"><button class="automation-ap-open" data-project="${esc(ap.projectId)}" data-session="${esc(sid)}" ${!conversation?'disabled':''}>${ic('repeat')}<span><strong>${esc(primary)}</strong><small>${esc(secondary)} · ${esc(status)}</small>${ap.instruction?`<span class="automation-ap-instruction" title="${esc(ap.instruction)}">${esc(ap.instruction.replace(/\s+/g,' '))}</span>`:''}</span></button><span class="automation-ap-remaining">${ap.remaining} continuations left</span>${ap.paused?`<button class="cr-secondary" data-resume-ap="${esc(sid)}" data-owner="${esc(ap.projectId)}">Review and resume</button>`:''}<button class="cr-secondary" data-stop-ap="${esc(sid)}">Stop autopilot</button></article>`;
      }).join('')+(Object.keys(data).length?'':'<p class="cr-empty">No conversation autopilots enabled. Open a conversation to enable autopilot from its menu.</p>');
      host.querySelectorAll('[data-session]').forEach(b=>b.onclick=()=>openConversation(b));
      host.querySelectorAll('[data-resume-ap]').forEach(b=>b.onclick=()=>window.rcProjectSpaces.resumeAutopilot(b.dataset.owner,b.dataset.resumeAp,loadAutomationAutopilots));
      host.querySelectorAll('[data-stop-ap]').forEach(b=>b.onclick=async()=>{b.disabled=true;try{await json('/api/autopilot/stop',{sessionId:b.dataset.stopAp});toast('Autopilot stopped. The current turn can finish.');await loadAutomationAutopilots();}catch(e){toast(e.message);b.disabled=false;}});
    }catch(e){host.innerHTML='<header class="automation-section-heading"><h2>Conversation autopilots</h2></header><p class="cr-note" role="status">'+esc(e.message)+' · Use Refresh to retry.</p>';}
    finally{automationBusy=false;if(automationAgain){automationAgain=false;loadAutomationAutopilots();}}
  }
  setInterval(()=>{if(section==='automations'&&!document.hidden)loadAutomationAutopilots();},15000);
  let automationWorkBusy=false,automationWorkAgain=false;
  function automationWorkIdentity(projectId,sessionId){
    const project=engine.state().projects.find(p=>p.id===projectId),conversation=project?.conversations?.find(c=>c.sessionId===sessionId),[primary,secondary]=conversationLabels(project,conversation);
    const provider=conversation?(conversation.provider||'claude'):sessionId?null:project?.provider||'claude';
    return `<button class="automation-work-open" data-project="${esc(projectId)}" data-session="${esc(sessionId)}" ${conversation?'':'disabled'}>${ic('chat')}<span><strong>${esc(primary)}</strong><small>${esc(secondary)}</small></span><span class="automation-provider">${provider==='codex'?'ChatGPT / Codex':provider==='claude'?'Claude':'Provider unavailable'}</span></button>`;
  }
  async function loadAutomationWork(){
    if(automationWorkBusy){automationWorkAgain=true;return;}automationWorkBusy=true;
    const queueHost=$('automationQueue'),timerHost=$('automationSessionTimers');
    const heading=(text,count)=>`<header class="automation-section-heading"><h2>${text}</h2>${count===undefined?'':`<span>${count}</span>`}</header>`;
    if(!queueHost.childElementCount)queueHost.innerHTML=heading('Planned and queued messages')+'<p class="cr-note" role="status">Loading queue…</p>';
    if(!timerHost.childElementCount)timerHost.innerHTML=heading('Session timers')+'<p class="cr-note" role="status">Checking conversation timer history…</p>';
    try{
      await Promise.allSettled([
        (async()=>{
          try{
            const queues=await json('/api/queue'),rows=Object.entries(queues).flatMap(([projectId,items])=>items.filter(item=>!['bot_event','bot_brief'].includes(item.sender?.kind)).map(item=>({projectId,item})));
            queueHost.innerHTML=heading('Planned and queued messages',rows.length)+rows.map(({projectId,item})=>`<article class="automation-work-row" data-planned="${esc(item.id)}"><div>${automationWorkIdentity(projectId,item.sessionId)}<p class="automation-work-preview">${esc(item.text)}</p><small class="automation-work-status">${esc(queueReason(item,queues))}</small></div><button class="cr-secondary" data-manage-queue="${esc(projectId)}">Manage queue</button></article>`).join('')+(rows.length?'':'<p class="cr-empty">No planned or queued messages.</p>');
            queueHost.querySelectorAll('[data-manage-queue]').forEach(b=>b.onclick=()=>{showSection('planner');$('plannerProject').value=b.dataset.manageQueue;renderPlanner();});
          }catch(e){queueHost.innerHTML=heading('Planned and queued messages')+`<p class="cr-note" role="status">${esc(e.message)} · Use Refresh to retry.</p>`;}
        })(),
        (async()=>{
          try{
            const response=await engine.api('/api/automations/session-timers');
            if(response.status===404){timerHost.innerHTML=heading('Session timers')+'<p class="cr-note" role="status">Session timer discovery needs the next backend release. Only gateway schedules are verified here.</p>';return;}
            if(!response.ok)throw new Error('Could not check session timers');
            const {jobs,warnings=[]}=await response.json();
            timerHost.innerHTML=heading('Session timers',jobs.length)+(jobs.length?'<p class="cr-note">These timers were recorded by Claude. They disappear when its process exits; their current status and timezone cannot be verified. They are not gateway schedules.</p>':'<p class="cr-empty">No session timers found in the checked history.</p>')+jobs.map(job=>`<article class="automation-work-row" data-session-timer="${esc(job.id)}"><div>${automationWorkIdentity(job.projectId,job.sessionId)}<p class="automation-work-status">Unverified · ${job.recurring?'Repeating':'One-off'} · <code>${esc(job.schedule)}</code> · CLI timezone unverified</p><details><summary>Timer ${esc(job.id)} · View planned prompt</summary><p class="automation-timer-prompt">${esc(job.prompt)}</p>${job.createdAt?`<small>Created ${esc(new Date(job.createdAt).toLocaleString())}</small>`:''}</details></div></article>`).join('')+(warnings.length?'<p class="cr-note" role="status">Some conversation history could not be fully checked. This list may be incomplete.</p>':'');
          }catch(e){timerHost.innerHTML=heading('Session timers')+`<p class="cr-note" role="status">${esc(e.message)} · Use Refresh to retry.</p>`;}
        })()
      ]);
      for(const host of [queueHost,timerHost])host.querySelectorAll('[data-session]').forEach(b=>b.onclick=()=>openConversation(b));
    }finally{automationWorkBusy=false;if(automationWorkAgain){automationWorkAgain=false;loadAutomationWork();}}
  }
  function segmented(id, items, value, label) {
    return `<div id="${id}" class="cr-segments" role="group" aria-label="${label}">${items.map(([v,t])=>`<button data-value="${v}" aria-pressed="${v===value}">${t}</button>`).join('')}</div>`;
  }
  function wireSegment(id, change) { $(id).querySelectorAll('button').forEach(b=>b.onclick=()=>{ $(id).querySelectorAll('button').forEach(x=>x.setAttribute('aria-pressed',String(x===b)));change(b.dataset.value); }); }
  function renderAccountsPage() {
    if ($('accountProvider')) return;
    $('crAccounts').innerHTML=`<div class="cr-heading"><div><h1>Dashboard</h1><p>Account usage, project costs, and routing.</p></div><div class="cr-actions"><button class="cr-secondary" id="accountHealth">${ic('user')} Health & capacity</button><button class="cr-secondary" id="accountExport">${ic('down')} Export CSV</button><button class="cr-primary" id="accountAdd">${ic('plus')} Add account</button></div></div>
      <section id="crProjectCosts" class="cr-project-costs" aria-label="Project cost estimates"></section><div class="cr-tools">${segmented('accountProvider',[['','All providers'],['codex','ChatGPT'],['claude','Claude']],accountProvider,'Provider')}<span class="sp"></span>${segmented('accountDays',[['7','7 days'],['30','30 days']],accountDays,'Usage date range')}<button class="cr-icon" id="accountRefresh" title="Refresh usage" aria-label="Refresh usage">${ic('repeat')}</button></div>
      <div id="accountStatus" role="status" class="cr-note"></div><div id="accountStats" class="cr-stats"></div>
      <div class="cr-charts"><section class="cr-chart-card"><header><h2>Activity over time</h2>${segmented('accountMetric',[['tokens','Tokens'],['attempts','Attempts']],chartMetric,'Chart metric')}</header><div class="chart-legend"><span><i></i>ChatGPT</span><span><i class="claude"></i>Claude</span><small>UTC</small></div><div id="accountChart"></div><div id="accountChartCaption" class="cr-chart-caption" role="status"></div></section><section class="cr-chart-card"><header><h2>Tokens by model</h2><span>Reported usage</span></header><div id="accountModels"></div></section></div>
      <div class="cr-section-head"><h2>Connected accounts <small id="accountCount"></small></h2><span id="accountSub"></span></div><div id="accountRows"></div><p id="accountCoverage" class="cr-note"></p>`;
    on('accountHealth',()=>showHealth()); on('accountAdd',()=>$('addAcctBtn').click()); on('accountExport',exportCsv);
    on('accountRefresh',()=>{engine.pollAccounts();loadAnalytics();});
    wireSegment('accountProvider',value=>{accountProvider=value;renderAccountRows();loadAnalytics();});
    wireSegment('accountDays',value=>{accountDays=value;loadAnalytics();});
    wireSegment('accountMetric',value=>{chartMetric=value;renderCharts();});
    let previousWidth=0;
    new ResizeObserver(entries=>{const width=Math.round(entries[0].contentRect.width);if(width!==previousWidth){previousWidth=width;renderCharts();}}).observe($('accountChart'));
    wireLedger($('accountRows'));renderAccountRows();
  }
  async function loadAnalytics() {
    if (!$('accountDays')) return;
    const version=++requestVersion, provider=accountProvider;
    analyticsError='';$('accountStatus').textContent='Updating usage…';
    try {
      const [data,policy]=await Promise.all([json('/api/accounts/analytics?days='+accountDays+(provider?'&provider='+provider:'')),json('/api/accounts/routing')]);
      if(version!==requestVersion)return;
      analytics=data;routing=policy;renderAnalytics();renderAccountRows();
    } catch(e) {if(version!==requestVersion)return;analytics=null;analyticsError=e.message;renderAnalytics();}
  }
  function selectedAccounts() { return engine.state().accounts.filter(a=>!accountProvider||a.provider===accountProvider); }
  const creditsAllowed=a=>!!routing?.policies?.[a.provider]?.allowCredits;
  function available(a) {return !a.paused&&!['limited','unauthenticated'].includes(a.state?.kind);}
  function renderAnalytics() {
    if(!$('accountStats'))return;
    const accounts=selectedAccounts(), rows=analytics?.rows||[];
    const attempts=rows.reduce((n,r)=>n+r.attempts,0), completed=rows.reduce((n,r)=>n+r.completed,0),reported=rows.reduce((n,r)=>n+r.reported,0),tokens=rows.reduce((n,r)=>n+totalTokens(r),0);
    $('accountStatus').textContent=analyticsError?'Usage could not be loaded: '+analyticsError:'';
    $('accountStats').innerHTML=[[`${accounts.filter(available).length} / ${accounts.length}`,'Available accounts','Current routing pool'],[analytics?compact(attempts):'—','Attempts','Includes retries and account switches'],[reported?compact(tokens):'—','Reported tokens',reported?`${reported} attempts with token reports`:'No token reports in this period'],[attempts?Math.round(completed/attempts*100)+'%':'—','Completed','Share of recorded attempts']].map(([n,t,sub])=>`<div><span>${t}</span><strong>${n}</strong><small>${sub}</small></div>`).join('');
    $('accountCoverage').textContent=analytics?`Collection began ${new Date(analytics.since).toLocaleString()}. ${analytics.scope}`:'Historical usage is unavailable. Current account limits remain visible.';
    $('accountExport').disabled=!analytics;renderCharts();
  }
  function chartEmpty(title, text) {return `<div class="chart-empty">${ic('snippet')}<strong>${title}</strong><span>${text}</span></div>`;}
  let chartSignature='';
  function renderCharts() {
    if(!$('accountChart'))return;
    const signature=JSON.stringify([analytics,analyticsError,accountProvider,chartMetric,Math.round($('accountChart').getBoundingClientRect().width)]);
    if(signature===chartSignature)return;chartSignature=signature;
    const rows=analytics?.rows||[], attempts=rows.reduce((n,r)=>n+r.attempts,0), reports=rows.reduce((n,r)=>n+r.reported,0);
    const value=r=>chartMetric==='tokens'?totalTokens(r):r.attempts;
    const daily=(analytics?.dates||[]).map(date=>({date,codex:rows.filter(r=>r.date===date&&r.provider==='codex').reduce((n,r)=>n+value(r),0),claude:rows.filter(r=>r.date===date&&r.provider==='claude').reduce((n,r)=>n+value(r),0)}));
    const hasData=chartMetric==='tokens'?reports:attempts;
    $('accountChartCaption').textContent='';
    if(!analytics) $('accountChart').innerHTML=chartEmpty(analyticsError?'Usage unavailable':'Loading activity',analyticsError?'Refresh to try again.':'Reading recorded attempts…');
    else if(!hasData) $('accountChart').innerHTML=chartEmpty(chartMetric==='tokens'?'No token reports yet':'No recorded activity',chartMetric==='tokens'?'Tokens appear when a completed attempt reports usage.':'Activity appears after an attempt ends.');
    else {
      const width=Math.max(220,Math.round($('accountChart').getBoundingClientRect().width)), height=185,left=35,right=12,top=12,bottom=30;
      const maxRaw=Math.max(1,...daily.flatMap(d=>[d.codex,d.claude]));const magnitude=10**Math.floor(Math.log10(maxRaw));const max=chartMetric==='attempts'?Math.max(4,Math.ceil(maxRaw/4)*4):Math.ceil(maxRaw/magnitude)*magnitude;
      const x=i=>left+i*(width-left-right)/Math.max(1,daily.length-1),y=v=>height-bottom-v/max*(height-top-bottom);
      let svg=`<svg class="activity-svg" viewBox="0 0 ${width} ${height}" role="group" aria-label="Daily ${chartMetric} by provider">`;
      for(let i=0;i<=4;i++){const v=max*i/4;svg+=`<line x1="${left}" x2="${width-right}" y1="${y(v)}" y2="${y(v)}" class="chart-grid"/><text x="${left-7}" y="${y(v)+3}" text-anchor="end">${compact(v)}</text>`;}
      for(const p of ['codex','claude'].filter(p=>!accountProvider||p===accountProvider)){
        const path=daily.map((d,i)=>(i?'L':'M')+x(i).toFixed(2)+' '+y(d[p]).toFixed(2)).join(' ');
        svg+=`<path class="chart-area ${p}" d="${path} L${x(daily.length-1)} ${y(0)} L${x(0)} ${y(0)} Z"/><path class="chart-line ${p}" d="${path}"/>`;
      }
      const labelCount=Math.min(daily.length,Math.max(2,Math.floor((width-left-right)/65)));
      const labelIndices=new Set(Array.from({length:labelCount},(_,i)=>Math.round(i*(daily.length-1)/Math.max(1,labelCount-1))));
      daily.forEach((d,i)=>{
        if(labelIndices.has(i))svg+=`<text x="${x(i)}" y="${height-8}" text-anchor="${i===0?'start':i===daily.length-1?'end':'middle'}">${new Date(d.date+'T12:00:00Z').toLocaleDateString(undefined,{month:'short',day:'numeric',timeZone:'UTC'})}</text>`;
        const hitWidth=(width-left-right)/Math.max(1,daily.length-1);
        svg+=`<g tabindex="0" role="button" data-day="${i}" aria-label="${d.date}: ChatGPT ${d.codex}, Claude ${d.claude} ${chartMetric}"><rect class="chart-hit" x="${Math.max(left,x(i)-hitWidth/2)}" y="${top}" width="${i===0||i===daily.length-1?hitWidth/2:hitWidth}" height="${height-bottom-top}"/><title>${d.date}: ChatGPT ${d.codex}, Claude ${d.claude} ${chartMetric}</title></g>`;
      });
      $('accountChart').innerHTML=svg+'</svg>';
      const inspect=b=>{const d=daily[Number(b.dataset.day)];$('accountChartCaption').textContent=`${d.date} · ChatGPT ${compact(d.codex)} · Claude ${compact(d.claude)} ${chartMetric}`;};
      $('accountChart').querySelectorAll('[data-day]').forEach(b=>{b.onclick=()=>inspect(b);b.onfocus=()=>inspect(b);b.onpointerenter=()=>inspect(b);b.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();inspect(b);}};});
      $('accountChartCaption').textContent='Select a day to inspect activity.';
    }
    const models=new Map();rows.forEach(r=>models.set(r.model,(models.get(r.model)||0)+totalTokens(r)));
    const entries=[...models].filter(([,n])=>n>0).sort((a,b)=>b[1]-a[1]),tokens=entries.reduce((n,[,v])=>n+v,0);
    if(!entries.length){$('accountModels').innerHTML=chartEmpty(!analytics?'Usage unavailable':reports?'Zero tokens reported':'No token reports yet',reports?'Reported usage totals zero in this period.':'Model usage appears when token reports arrive.');return;}
    const colors=['var(--chart-green)','var(--chart-purple)','#648cae','#b59060','#a57e9b','#83916a'];let offset=0;
    const slices=entries.map(([m,n],i)=>{const fraction=n/tokens*100;const circle=`<circle cx="60" cy="60" r="46" pathLength="100" fill="none" stroke="${colors[i%colors.length]}" stroke-width="13" stroke-dasharray="${fraction} ${100-fraction}" stroke-dashoffset="${-offset}"><title>${esc(m)}: ${n.toLocaleString()} tokens</title></circle>`;offset+=fraction;return circle;}).join('');
    $('accountModels').innerHTML=`<div class="model-chart"><div class="model-donut"><svg viewBox="0 0 120 120" role="img" aria-label="${tokens.toLocaleString()} reported tokens by model">${slices}</svg><div><strong>${compact(tokens)}</strong><small>tokens</small></div></div><div class="model-legend">${entries.map(([m,n],i)=>`<div title="${esc(m)}: ${n.toLocaleString()} tokens"><i style="background:${colors[i%colors.length]}"></i><span>${esc(m)}</span><strong>${n/tokens<.01?'&lt;1':Math.round(n/tokens*100)}%</strong></div>`).join('')}</div></div>`;
  }
  function creditBadge(a){
    const c=a.quota?.credits;if(!c||a.paused||a.state?.kind==='unauthenticated')return '';
    const used=quotaWindows(a).all.some(w=>w.utilization*(a.provider==='codex'?100:1)>=100);
    if(used&&c.available&&creditsAllowed(a))return '<span class="credit-badge on">On credits</span>';
    if(used&&c.available)return '<span class="credit-badge">Credits · switch off</span>';
    if(used&&!c.available)return '<span class="credit-badge off">No credits left</span>';
    return c.unlimited?'<span class="credit-badge">Unlimited credits</span>':'';
  }
  function quotaWindows(a) {
    const q=a.quota;
    const windows=(q?.windows?.length?q.windows:q?[{...q.fiveHour,label:'5-hour'},{...q.sevenDay,label:'7-day'},...(q.weeklyScoped||[])]:[]).filter(w=>Number.isFinite(w.utilization));
    const five=windows.find(w=>/^5[ -]hour$/i.test(w.label)),seven=windows.find(w=>/^7[ -]day$/i.test(w.label));
    return {five,seven,other:windows.filter(w=>w!==five&&w!==seven),all:windows};
  }
  function loginNote(a) {
    if(a.provider==='codex'||a.paused||a.state?.kind==='unauthenticated'||!Number.isFinite(a.loginExpiresAt))return '';
    const days=Math.floor((a.loginExpiresAt-Date.now())/864e5),when=new Date(a.loginExpiresAt).toLocaleDateString(undefined,{month:'short',day:'numeric',year:'numeric'});
    const text=days<0?'Login has expired · sign in again':`Signs in again by ${when} (${days<=0?'today':days+(days===1?' day':' days')})`;
    return `<small class="login-note${days<=10?' soon':''}" data-login-note>${esc(text)}</small>`;
  }
  function quotaFreshness(a) { return a.quotaStale?`<small class="cr-stale">Cached reading${a.quotaAt?' · '+esc(new Date(a.quotaAt).toLocaleString()):''}${a.quotaError?`<span class="cr-stale-why" style="opacity:.7"> · ${esc(String(a.quotaError).slice(0,120))}</span>`:''}</small>`:a.quotaError?'<small class="cr-stale">Usage temporarily unavailable</small>':''; }
  const liftedCell='<div class="cr-quota quota-missing"><small>5-hour: no limit</small></div>';
  function quotaCell(a,w,label) {
    if(!w&&a.quota?.fiveHourLifted&&/^5[ -]hour/i.test(label))return liftedCell;
    if(!w)return `<div class="cr-quota quota-missing"><span class="quota-label">${esc(label)}</span><small>Not reported</small></div>`;
    const p=Math.max(0,Math.min(100,Math.floor(w.utilization*(a.provider==='codex'?100:1))));
    const date=w.resetsAt?new Date(typeof w.resetsAt==='number'?w.resetsAt*1000:w.resetsAt):null;
    if(date&&!isNaN(date)&&date.getTime()<=Date.now())return `<div class="cr-quota quota-missing"><span class="quota-label">${esc(label)}</span><small>Window reset · awaiting update</small></div>`;
    return `<div class="cr-quota"><div><span class="quota-label">${esc(label)}</span><strong>${p}%</strong></div><div class="cr-track ${p>=90?'high':''}" role="meter" aria-label="${esc(label)} used" aria-valuenow="${p}" aria-valuemin="0" aria-valuemax="100"><i style="width:${p}%"></i></div><small>${date&&!isNaN(date)?'Resets '+esc(date.toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})):'Reset time not reported'}</small></div>`;
  }
  function quota(a) {const qw=quotaWindows(a);return (a.quota?.fiveHourLifted&&!qw.five?liftedCell:'')+qw.all.map(w=>quotaCell(a,w,w.label)).join('')+quotaFreshness(a);}
  // ---- Connected accounts: the Ledger ------------------------------------------------
  // Grouped by provider, one fixed-height row per account, a click opens an inline detail
  // panel. Every action calls the same endpoints the old table and dialog used.
  let accountOpen = '';
  const LG_MIN = 60e3, LG_HOUR = 36e5, LG_DAY = 864e5;
  const lgTime = t => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const lgDay = t => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
  function lgClock(t) {
    const now = Date.now(), diff = Math.round((lgDay(t) - lgDay(now)) / LG_DAY), time = lgTime(t);
    if (diff === 0) return time;
    if (diff === 1) return 'tomorrow ' + time;
    if (diff === -1) return 'yesterday ' + time;
    if (diff > 1 && diff < 7) return new Date(t).toLocaleDateString(undefined, { weekday: 'short' }) + ' ' + time;
    return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' + time;
  }
  function lgSpan(ms) {
    ms = Math.abs(ms);
    if (ms < LG_MIN) return 'under a minute';
    if (ms < LG_HOUR) return Math.round(ms / LG_MIN) + ' m';
    const mins = Math.round(ms / LG_MIN);
    if (mins < 1440) { const h = Math.floor(mins / 60), m = mins % 60; return h + ' h' + (m ? ' ' + m + ' m' : ''); }
    const d = Math.floor(mins / 1440), h = Math.round((mins % 1440) / 60);
    return h === 24 ? (d + 1) + ' d' : d + ' d' + (h && d < 3 ? ' ' + h + ' h' : '');
  }
  const lgUntil = t => 'in ' + lgSpan(t - Date.now());
  const lgAgo = t => (Date.now() - t < LG_MIN ? 'just now' : lgSpan(Date.now() - t) + ' ago');
  const lgResetMs = w => typeof w.resetsAt === 'number' ? w.resetsAt * 1000 : w.resetsAt ? Date.parse(w.resetsAt) : NaN;
  // Only the windows that apply: a lifted 5-hour window is absent, a window that has reset since
  // the last read is kept but flagged (its figure is old news).
  function lgWindows(a) {
    const scale = a.provider === 'codex' ? 100 : 1;
    return quotaWindows(a).all.map((w, i) => {
      const label = String(w.label || ''), five = /^5[ -]hour$/i.test(label), seven = /^7[ -]day$/i.test(label), reset = lgResetMs(w);
      return { key: i, label: label || 'Limit', short: five ? '5h' : seven ? '7d' : label.replace(/ weekly$/i, ''), pct: Math.max(0, Math.min(100, Math.floor(+(w.utilization * scale).toFixed(6)))), reset, expired: Number.isFinite(reset) && reset <= Date.now() };
    });
  }
  function lgBinding(a, wins) {
    const live = wins.filter(w => !w.expired);
    if (!live.length) return null;
    if (a.state?.kind === 'limited' && a.state.until) {
      const u = a.state.until * 1000, full = live.filter(w => w.pct >= 100).sort((x, y) => Math.abs(x.reset - u) - Math.abs(y.reset - u));
      if (full.length) return full[0];
    }
    return live.slice().sort((x, y) => y.pct - x.pct || (x.reset || 0) - (y.reset || 0))[0];
  }
  // One of a fixed set of states; the rank also orders a group (needs you first after serving).
  function lgStatus(a) {
    const k = a.state?.kind;
    if (k === 'unauthenticated') return a.signingIn ? { k: 'signing', word: 'Signing in', rank: 3 } : { k: 'out', word: 'Signed out', rank: 2 };
    if (a.paused) return { k: 'paused', word: 'Paused', rank: 7 };
    // Not ready beats ok: a row that reads Ready while the router skips it is a lie.
    if (a.notReadyReason) return { k: 'prep', word: 'Preparing', rank: 5 };
    if (k === 'limited') return { k: 'rest', word: 'Resting', rank: 4 };
    if (k === 'ok') return a.active ? { k: 'serving', word: 'Serving', rank: 0 } : { k: 'ready', word: 'Ready', rank: 1 };
    return { k: 'unk', word: 'Not checked yet', rank: 6 };
  }
  const lgReady = a => a.state?.kind === 'ok' && !a.paused && !a.notReadyReason;
  const lgNeedsYou = a => a.state?.kind === 'unauthenticated' && !a.signingIn;
  const lgTone = (a, w, bind) => (w.pct >= 100 || (a.state?.kind === 'limited' && w === bind)) ? 'full' : w.pct >= 80 ? 'warn' : '';
  const lgBar = (pct, tone) => `<span class="lg-bar ${tone}" aria-hidden="true"><i style="width:${pct}%"></i></span>`;
  // The stale / failed reading note: age of the reading, or that the read failed.
  function lgNote(a) {
    if (a.idle) return null; // resting, not failing: the time cell says so
    if (a.quotaStale) return { long: 'read ' + lgAgo(a.quotaAt), short: lgSpan(Date.now() - a.quotaAt) + ' old' };
    if (a.quotaError) return { long: 'last read failed', short: 'read failed' };
    return null;
  }
  // Rows that show "resets <time>" have a free second line in the Back/resets cell for the note.
  const lgTimeHosts = (a, st) => ['ready', 'serving', 'paused'].includes(st.k) && !!lgNote(a) && !!lgBinding(a, lgWindows(a));
  function lgUsage(a, st) {
    if (st.k === 'out' || st.k === 'signing') return '<span class="lg-cap">Sign in to read usage</span>';
    const wins = lgWindows(a), bind = lgBinding(a, wins);
    const n = lgNote(a), hosted = lgTimeHosts(a, st);
    const note = n ? `<span class="lg-mnote warn"><span class="long">${esc(n.long)}</span><span class="short">${esc(n.short)}</span></span>` : '';
    if (!bind) {
      const text = wins.some(w => w.expired) ? 'Window reset, awaiting update' : a.quota?.fiveHourLifted ? 'No 5-hour limit' : 'No usage reported';
      return `<div class="lg-meters"><span class="lg-cap">${text}</span>${note}</div>`;
    }
    // A note kept in this cell leaves room for one window only, so the row stays one height.
    const lines = [bind, ...wins.filter(w => w !== bind && !w.expired && w.pct >= 1)].slice(0, n && !hosted ? 1 : 3);
    const rows = lines.map(w => `<div class="lg-m ${w === bind ? 'bind' : ''} ${lgTone(a, w, bind)}"><span class="lg-mcap" title="${esc(w.label)}">${esc(w.short)}</span>${lgBar(w.pct, lgTone(a, w, bind))}<span class="lg-mpct">${w.pct}%</span></div>`).join('');
    return `<div class="lg-meters ${n ? 'dim' : ''}" role="group" aria-label="${esc(lines.map(w => w.label + ' ' + w.pct + '% used').join(', '))}">${rows}${note ? `<div class="lg-m note ${hosted ? 'lg-ph' : ''}">${note}</div>` : ''}</div>`;
  }
  function lgTimeCell(a, st) {
    if (st.k === 'rest') {
      const u = a.state.until ? a.state.until * 1000 : 0, est = a.state.estimated;
      if (!u) return '<span class="lg-main">Back later</span><span class="lg-sub">limit reached</span>';
      return `<span class="lg-main">${est ? '~' : ''}${esc(lgClock(u))}</span><span class="lg-sub">${esc(lgUntil(u))}${est ? ', estimated' : ''}</span>`;
    }
    if (st.k === 'out') return a.loginExpired ? `<span class="lg-sub" title="${esc(lgDate(a.loginExpiredAt))}">Login expired ${esc(lgDate(a.loginExpiredAt))}</span>` : '<span class="lg-sub">Waiting for you</span>';
    if (st.k === 'signing') return '<span class="lg-sub">Waiting for browser</span>';
    if (st.k === 'prep') return `<span class="lg-sub" title="${esc(a.notReadyReason)}">${esc(String(a.notReadyReason).slice(0, 48))}</span>`;
    const b = lgBinding(a, lgWindows(a));
    if (a.idle && (st.k === 'ready' || st.k === 'serving')) {
      return b && Number.isFinite(b.reset) ? `<span class="lg-dim">resets</span> <span class="lg-main">${esc(lgClock(b.reset))}</span><span class="lg-stale">idle · usage read on next use</span>` : '<span class="lg-sub">idle · usage read on next use</span>';
    }
    const n = lgTimeHosts(a, st) ? lgNote(a) : null;
    return b && Number.isFinite(b.reset) ? `<span class="lg-dim">resets</span> <span class="lg-main">${esc(lgClock(b.reset))}</span>${n ? `<span class="lg-stale">${esc(n.long)}</span>` : ''}` : '';
  }
  const lgDate = ms => Number.isFinite(ms) ? new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
  const lgTesting = new Set();
  function lgTestLine(a) {
    const t = a.signinTest;
    if (!t) return '';
    const text = t.outcome === 'works' || t.outcome === 'limited' ? 'Signed in: works again' : t.outcome === 'expired' ? 'Sign-in expired: sign in again' : 'Test inconclusive' + (t.text ? ': ' + t.text : '');
    return `<p class="lg-dnote" data-signin-test-result>${esc(text)}</p>`;
  }
  const lgDaysLeft = a => a.provider === 'codex' || !Number.isFinite(a.loginExpiresAt) ? null : Math.floor((a.loginExpiresAt - Date.now()) / LG_DAY);
  function lgLife(a) {
    const d = lgDaysLeft(a);
    if (d == null || d > 10 || a.state?.kind === 'unauthenticated' || a.paused) return '';
    const text = d < 0 ? 'expired' : d <= 0 ? 'today' : d + ' d left';
    return `<span class="lg-life ${d <= 3 ? 'urgent' : 'warn'}" title="Sign in again by ${esc(new Date(a.loginExpiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }))}">${text}</span>`;
  }
  function lgRow(a, group) {
    const st = lgStatus(a), open = accountOpen === a.name, name = accountName(a);
    const next = a.nextUp && !a.active && lgReady(a) ? '<span class="lg-next">next up</span>' : '';
    const lead = st.k === 'out' ? `<button type="button" class="lg-btn primary sm" data-lg="login" data-n="${esc(a.name)}" aria-label="Sign in ${esc(name)}">Sign in</button>`
      : st.k === 'signing' ? `<button type="button" class="lg-btn sm" data-lg="login" data-n="${esc(a.name)}" aria-label="Continue signing in ${esc(name)}">Continue</button>` : '';
    return `<li class="lg-item st-row-${st.k} ${a.active ? 'is-serving' : ''} ${open ? 'is-open' : ''}" data-account="${esc(a.name)}" data-provider="${esc(a.provider)}">
      <div class="lg-row">
        <span class="lg-c lg-status"><span class="lg-st st-${st.k}"><i class="lg-glyph" aria-hidden="true"></i><span class="lg-word">${esc(st.word)}</span>${next}</span></span>
        <span class="lg-c lg-who"><button type="button" class="lg-acct" data-lg="toggle" data-n="${esc(a.name)}" data-fk="t-${esc(a.name)}" aria-expanded="${open}"${open ? ` aria-controls="lg-d-${esc(a.name)}"` : ''}><span class="lg-chev" aria-hidden="true"></span><span class="lg-aname">${esc(name)}</span>${a.email && a.email !== name ? `<span class="lg-amail">${esc(a.email)}</span>` : ''}</button><span class="lg-life-inline">${lgLife(a)}</span></span>
        <span class="lg-c lg-usage">${lgUsage(a, st)}</span>
        <span class="lg-c lg-time">${lgTimeCell(a, st)}</span>
        <span class="lg-c lg-life-col">${lgLife(a)}</span>
        <span class="lg-c lg-act">${lead}<button type="button" class="lg-kebab" data-lg="menu" data-n="${esc(a.name)}" aria-haspopup="menu" aria-label="More actions for ${esc(name)}">${ic('more')}</button></span>
      </div>${open ? lgDetail(a, st) : ''}</li>`;
  }
  // Why the router skips this account now (explain() reasons from the server), only when it says something
  // the status word does not already say.
  function lgWhy(a, st) {
    const own = { out: a.loginExpired ? 'Login expired: sign in again' : 'Sign-in required', signing: 'Sign-in required', paused: 'Account is paused', prep: a.notReadyReason, rest: 'Usage limit has not reset' }[st.k];
    const why = (a.skipReasons || []).filter(r => r !== own);
    return why.length ? `<dt>Not used because</dt><dd class="lg-err">${why.map(esc).join('; ')}</dd>` : '';
  }
  function lgDetail(a, st) {
    const wins = lgWindows(a), bind = lgBinding(a, wins), n = esc(a.name);
    const winRows = wins.length ? wins.map(w => `<li class="${w === bind ? 'is-bind' : ''}"><span class="lg-dl">${esc(w.label)}${w === bind ? ' <em>binds</em>' : ''}</span>${lgBar(w.expired ? 0 : w.pct, lgTone(a, w, bind))}<span class="lg-dp">${w.expired ? '—' : w.pct + '%'}</span><span class="lg-dr">${w.expired ? 'Window reset ' + esc(lgAgo(w.reset)) + ', awaiting update' : Number.isFinite(w.reset) ? 'resets ' + esc(lgClock(w.reset)) + ' · ' + esc(lgUntil(w.reset)) : 'Reset time not reported'}</span></li>`).join('') : '<li class="lg-none">No usage windows reported</li>';
    const lifted = a.quota?.fiveHourLifted ? '<p class="lg-dnote">No 5-hour limit on this account.</p>' : '';
    const credits = creditBadge(a);
    const rows = (analytics?.rows || []).filter(r => r.account === a.name), reports = rows.reduce((s, r) => s + r.reported, 0);
    const period = analytics ? rows.reduce((s, r) => s + r.attempts, 0) + ' attempts · ' + (reports ? compact(rows.reduce((s, r) => s + totalTokens(r), 0)) + ' tokens' : 'no token reports') + ' in the last ' + accountDays + ' days' : 'Unavailable';
    const days = lgDaysLeft(a);
    const signIn = a.loginExpired ? `<span data-login-note>Login expired on ${esc(lgDate(a.loginExpiredAt))} · sign in again</span>` : days == null ? (st.k === 'out' || st.k === 'signing' ? 'Signed out' : '—')
      : `<span data-login-note class="${days <= 10 ? 'lg-soon' : ''}">${days < 0 ? 'Login has expired · sign in again' : `Signs in again by ${esc(new Date(a.loginExpiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }))} (${days <= 0 ? 'today' : days + (days === 1 ? ' day' : ' days')})`}</span>`;
    const b = (act, label, cls = '') => `<button type="button" class="lg-btn sm ${cls}" data-lg="${act}" data-n="${n}">${label}</button>`;
    const acts = [];
    if (st.k === 'out') acts.push(b('login', 'Sign in', 'primary'));
    else if (st.k === 'signing') acts.push(b('login', 'Continue sign-in', 'primary'));
    if (lgReady(a) && !a.nextUp) acts.push(b('next', 'Use for next message'));
    acts.push(b('pause', a.paused ? 'Resume account' : 'Pause account'));
    if (a.canTestSignin) { const busy = a.signinTesting || lgTesting.has(a.name); acts.push(`<button type="button" class="lg-btn sm" data-lg="signin-test" data-n="${n}" ${busy ? 'disabled' : ''}>${busy ? 'Testing…' : 'Test sign-in'}</button>`); }
    if (st.k !== 'out' && st.k !== 'signing') acts.push(b('login', 'Sign in again'));
    acts.push(b('details', 'Rename &amp; details…'));
    if (a.state?.kind === 'limited' && !a.paused) acts.push(b('force', 'Override reported limit'));
    if (a.provider === 'claude') acts.push(b('consent', 'Grant design access'), b('design', 'Claude Design login'));
    acts.push(b('remove', 'Remove account', 'danger'));
    return `<div class="lg-detail" id="lg-d-${n}" role="region" aria-label="${esc(accountName(a))} details">
      <div><h4>Usage windows</h4><ul class="lg-dwins">${winRows}</ul>${lifted}</div>
      <div><h4>Usage reading</h4><dl class="lg-kv"><dt>Read</dt><dd>${a.quotaAt ? esc(lgAgo(a.quotaAt)) : 'Not yet'}${a.quotaStale ? ' <span class="lg-tag">stale</span>' : ''}</dd>${a.quotaError ? `<dt>Last error</dt><dd class="lg-err">${esc(String(a.quotaError).slice(0, 160))}</dd>` : ''}${a.quotaRetryAt ? `<dt>Next try</dt><dd>${esc(lgUntil(a.quotaRetryAt))}</dd>` : ''}${a.notReadyReason ? `<dt>Not ready</dt><dd>${esc(a.notReadyReason)}</dd>` : ''}${a.idle ? '<dt>Idle</dt><dd>The access token renews on this account\'s next use; usage is read then.</dd>' : ''}${lgWhy(a, st)}</dl>${lgTestLine(a)}</div>
      <div><h4>Account</h4><dl class="lg-kv"><dt>Provider</dt><dd>${esc(providerName(a.provider))}${a.plan ? ' · ' + esc(a.plan) : ''}</dd><dt>Account id</dt><dd><code>${n}</code></dd>${a.provider === 'claude' ? `<dt>Sign-in</dt><dd>${signIn}</dd>` : ''}<dt>Capacity</dt><dd>${a.reservePercent ? 'keeps ' + esc(a.reservePercent) + '% in reserve' : 'no reserve'} · ${a.maxConcurrent ? 'max ' + esc(a.maxConcurrent) + ' at once' : 'no concurrency cap'}</dd><dt>Activity</dt><dd>${esc(period)}</dd>${credits ? `<dt>Credits</dt><dd>${credits}</dd>` : ''}</dl></div>
      <div class="lg-actions">${acts.join('')}</div></div>`;
  }
  function lgGroupHead(p, list) {
    const serving = list.filter(a => a.active && lgReady(a)), out = list.filter(lgNeedsYou).length;
    const bits = [`<b>${list.filter(lgReady).length} of ${list.length} ready</b>`, serving.length ? 'serving: ' + serving.map(a => esc(accountName(a))).join(', ') : '<span class="lg-warn">nothing serving</span>'];
    if (out) bits.push(`<span class="lg-bad">${out} signed out</span>`);
    return `<header class="lg-ghead"><h3><i class="lg-dot ${p}" aria-hidden="true"></i>${providerName(p)}</h3><span class="lg-gsum">${bits.join('<span class="lg-sep" aria-hidden="true">·</span>')}</span></header>`;
  }
  function lgGroupFoot(p) {
    const pol = routing?.policies?.[p];
    return `<footer class="lg-gfoot"><span class="lg-route">Routing${pol ? ': <b>' + esc(strategyLabels[pol.strategy] || 'Stay on current') + '</b>' : ''} <button type="button" class="lg-link" data-lg="routing">Change</button></span><label class="lg-switch"><input type="checkbox" role="switch" class="lg-swin" data-allow-credits="${p}" ${pol?.allowCredits ? 'checked' : ''} ${routing ? '' : 'disabled'}><span class="lg-sw" aria-hidden="true"></span>Use extra credits when every ${providerName(p)} account rests</label></footer>`;
  }
  function renderAccountRows() {
    if (!$('accountRows')) return;
    const all = selectedAccounts(), providers = ['codex', 'claude'].filter(p => all.some(a => a.provider === p));
    const ready = all.filter(lgReady).length, needs = all.filter(lgNeedsYou).length;
    $('accountCount').textContent = all.length;
    if ($('accountSub')) $('accountSub').textContent = all.length ? `${ready} ready${needs ? ' · ' + needs + ' need you to sign in' : ''}` : '';
    // Rows follow the router's own order for that provider (Settings > Routing), so the table
    // reads top to bottom the way failover tries the accounts. Until the policy has loaded, and
    // for an account missing from it, fall back to state then name.
    const routeIndex = a => { const o = routing?.policies?.[a.provider]?.order; const i = o ? o.indexOf(a.name) : -1; return i < 0 ? Infinity : i; };
    const cmp = (x, y) => { const rx = routeIndex(x), ry = routeIndex(y); if (rx !== ry) return rx < ry ? -1 : 1; return lgStatus(x).rank - lgStatus(y).rank || accountName(x).localeCompare(accountName(y), undefined, { numeric: true, sensitivity: 'base' }) || x.name.localeCompare(y.name); };
    const html = providers.length ? `<div class="lg"><div class="lg-thead" aria-hidden="true"><span>Status</span><span>Account</span><span>Usage</span><span>Back / resets</span><span>Sign-in</span><span></span></div>${providers.map(p => {
      const list = all.filter(a => a.provider === p).sort(cmp);
      return `<section class="lg-group" aria-label="${providerName(p)} accounts">${lgGroupHead(p, list)}<ul class="lg-list">${list.map(a => lgRow(a)).join('')}</ul>${lgGroupFoot(p)}</section>`;
    }).join('')}</div>` : '<div class="cr-empty">No accounts connected. Add an account to get started.</div>';
    if (html !== accountSignature) {
      const focusKey = document.activeElement?.dataset?.fk || (document.activeElement?.dataset?.allowCredits && 'c-' + document.activeElement.dataset.allowCredits);
      accountSignature = html; $('accountRows').innerHTML = html;
      wireCreditSwitches($('accountRows'));
      if (focusKey) [...$('accountRows').querySelectorAll('[data-fk],[data-allow-credits]')].find(el => (el.dataset.fk || 'c-' + el.dataset.allowCredits) === focusKey)?.focus({ preventScroll: true });
    }
    renderAnalytics();
  }
  function lgToggle(name) {
    accountOpen = accountOpen === name ? '' : name;
    renderAccountRows();
    $('accountRows').querySelector(`[data-fk="t-${CSS.escape(name)}"]`)?.focus({ preventScroll: true });
  }
  async function removeAccountFlow(a, button) {
    const confirmed = await engine.confirm({ title: 'Remove ' + accountName(a) + '?', message: 'This removes the saved login from the panel. Future attempts will use the remaining accounts.', confirmText: 'Remove account', danger: true });
    return confirmed ? mutate(button, '/api/accounts/remove', { name: a.name }, 'Account removed.') : false;
  }
  async function lgAct(kind, a, el) {
    switch (kind) {
      case 'toggle': return lgToggle(a.name);
      case 'next': return mutate(el, '/api/accounts/active', { name: a.name }, 'Next account updated.');
      case 'pause': return mutate(el, '/api/accounts/paused', { name: a.name, paused: !a.paused }, a.paused ? 'Account resumed.' : 'Account paused.');
      case 'details': return accountDetail(a);
      case 'login': return engine.accountAction('login', a, el);
      case 'signin-test': {
        if (lgTesting.has(a.name)) return;
        lgTesting.add(a.name); renderAccountRows();
        try { const r = await json('/api/accounts/test-signin', { name: a.name }); toast(r.outcome === 'works' || r.outcome === 'limited' ? 'Signed in: works again.' : r.outcome === 'expired' ? 'Sign-in expired: sign in again.' : 'Test inconclusive' + (r.text ? ': ' + r.text : '.')); }
        catch (e) { toast(e.message); }
        finally { lgTesting.delete(a.name); try { await engine.pollAccounts(); } catch { /* next poll */ } renderAccountRows(); }
        return;
      }
      case 'force': case 'consent': case 'design': return engine.accountAction(kind, a, el);
      case 'remove': return removeAccountFlow(a, el);
      case 'routing': return settings('routing');
      case 'menu': {
        const st = lgStatus(a), open = accountOpen === a.name;
        return openMenu(el, [
          { label: a.nextUp ? 'Next message' : 'Use for next message', icon: 'up', disabled: !lgReady(a) || a.nextUp, run: () => lgAct('next', a, el) },
          { label: a.paused ? 'Resume account' : 'Pause account', icon: 'repeat', run: () => lgAct('pause', a, el) },
          { label: st.k === 'out' || st.k === 'signing' ? 'Sign in' : 'Sign in again', icon: 'key', run: () => lgAct('login', a, el) },
          ...(a.canTestSignin ? [{ label: a.signinTesting || lgTesting.has(a.name) ? 'Testing…' : 'Test sign-in', icon: 'key', disabled: !!a.signinTesting || lgTesting.has(a.name), run: () => lgAct('signin-test', a, el) }] : []),
          { label: open ? 'Hide details' : 'Show details', icon: 'chevron', run: () => lgToggle(a.name) },
          { label: 'Rename & advanced…', icon: 'edit', run: () => accountDetail(a) },
          { label: 'Remove account', icon: 'trash', danger: true, run: () => lgAct('remove', a, el) },
        ]);
      }
    }
  }
  // Delegated once: the rows are rebuilt on every poll, the host is not.
  function wireLedger(host) {
    // Narrow layouts by the list's own width (was a CSS container query; WebKit clamps the
    // scroll position when a size container's contents are replaced, so Safari jumped up).
    const sizeClasses = width => { host.classList.toggle('lg-w1090', width > 0 && width <= 1090); host.classList.toggle('lg-w800', width > 0 && width <= 800); };
    sizeClasses(host.clientWidth);
    if (window.ResizeObserver) new ResizeObserver(entries => sizeClasses(Math.round(entries[0].contentRect.width))).observe(host);
    host.addEventListener('click', e => {
      const el = e.target.closest('[data-lg]');
      const find = n => engine.state().accounts.find(a => a.name === n);
      if (el) { const a = find(el.dataset.n); if (a || el.dataset.lg === 'routing') lgAct(el.dataset.lg, a, el); return; }
      // Anywhere else on a row opens it, like the account button does.
      const row = e.target.closest('.lg-row');
      if (row && !e.target.closest('a,button,input,select,label,.lg-detail')) lgToggle(row.closest('.lg-item').dataset.account);
    });
  }
  async function mutate(button,url,body,message) {button.disabled=true;try{await json(url,body);await engine.pollAccounts();if(section==='accounts')await loadAnalytics();toast(message);return true;}catch(e){toast(e.message);return false;}finally{if(button.isConnected)button.disabled=false;}}
  // One switch per provider, off until a person turns it on. Off means a used-up
  // plan stops or moves the work; on means it continues on paid usage.
  function creditSwitches(where){
    const copy={codex:'ChatGPT credits bought for the workspace. Turns keep running on them once the plan window is used up.',claude:'Extra usage on the claude.ai account. The account must have claimed it; if not, the turn fails over as before.'};
    return `<section class="credit-switches ${where}"><header><h3>${ic('zap')} Extra credits</h3><p>Off: when a plan window is used up the work waits or moves to another account. On: it continues on paid usage until that runs out too.</p></header>${['codex','claude'].map(p=>`<label class="memory-switch credit-switch" data-credit-provider="${p}"><input type="checkbox" role="switch" class="setting-switch" data-allow-credits="${p}" ${routing?.policies?.[p]?.allowCredits?'checked':''}><span><strong>${providerName(p)}</strong><small>${copy[p]}</small></span></label>`).join('')}</section>`;
  }
  function wireCreditSwitches(host){
    host.querySelectorAll('[data-allow-credits]').forEach(input=>input.onchange=async()=>{
      const provider=input.dataset.allowCredits,on=input.checked;input.disabled=true;
      try{routing=await json('/api/accounts/routing',{provider,allowCredits:on});await engine.pollAccounts();renderAccountRows();toast(on?providerName(provider)+' will continue on extra credits.':providerName(provider)+' stops at the plan limit.');}
      catch(err){input.checked=!on;toast(err.message);}
      finally{input.disabled=false;}
    });
  }
  function accountDetail(a) {
    if(!a)return;
    const d=document.createElement('dialog');d.className='cr-dialog';d.id='accountDetail';d.setAttribute('aria-label','Account details');
    const rows=(analytics?.rows||[]).filter(r=>r.account===a.name),reports=rows.reduce((n,r)=>n+r.reported,0);
    d.innerHTML=`<header><h2>Account details</h2><button class="cr-icon" data-close aria-label="Close account details">${ic('x')}</button></header><div class="cr-identity detail-identity">${identity(a)}</div><form id="accountNameForm"><label for="accountLabel">Account name</label><div class="name-edit"><input id="accountLabel" value="${esc(a.label||'')}" placeholder="${esc(accountName(a))}" maxlength="80"><button class="cr-secondary">Save</button></div><small class="cr-note">Leave empty to use the name from your provider.</small><div id="accountNameStatus" class="cr-note" role="status"></div></form>${loginNote(a)}<h3>Usage limits</h3><p class="detail-status"><span class="cr-account-state ${available(a)?'ready':a.paused?'paused':a.state?.kind==='limited'||a.state?.kind==='unauthenticated'?'limited':'unknown'}">${esc(accountStatus(a))}</span>${limitNote(a)?` <span class="limit-note">${esc(limitNote(a))}</span>`:''}</p><div class="detail-quotas">${quota(a)||'<p>No usage limits reported.</p>'}</div><p>${analytics?rows.reduce((n,r)=>n+r.attempts,0)+' recorded attempts · '+(reports?compact(rows.reduce((n,r)=>n+totalTokens(r),0))+' reported tokens':'No token reports')+' in the selected period.':'Activity for this period is unavailable.'}</p><div class="cr-dialog-actions"><button class="cr-secondary" data-pause>${a.paused?'Resume account':'Pause account'}</button><button class="cr-secondary" data-next ${!available(a)||a.nextUp?'disabled':''}>${a.nextUp?'Next message':'Use for next message'}</button><button class="cr-secondary" data-action="login">Sign in again</button></div><p>Pausing excludes this account from future attempts. Running conversations continue.</p><details class="account-advanced"><summary>Connection details & advanced controls</summary><p>Connection ID: <code>${esc(a.name)}</code> · ${providerName(a.provider)}</p><div class="cr-dialog-actions">${a.state?.kind==='limited'&&!a.paused?'<button class="cr-secondary" data-action="force">Override reported limit</button>':''}${a.provider==='claude'?'<button class="cr-secondary" data-action="consent">Grant design access</button><button class="cr-secondary" data-action="design">Claude Design login</button>':''}<button class="cr-secondary danger" data-action="remove">Remove account</button></div></details>`;
    document.body.append(d);d.showModal();d.addEventListener('close',()=>d.remove());d.querySelector('[data-close]').onclick=()=>d.close();
    d.querySelector('[data-pause]').onclick=async e=>{if(await mutate(e.target,'/api/accounts/paused',{name:a.name,paused:!a.paused},a.paused?'Account resumed.':'Account paused.'))d.close();};
    d.querySelector('[data-next]').onclick=e=>mutate(e.target,'/api/accounts/active',{name:a.name},'Next account updated.');
    d.querySelectorAll('[data-action]').forEach(b=>b.onclick=async()=>{const action=b.dataset.action;
      if(action==='remove'){if(await removeAccountFlow(a,b))d.close();return;}
      if(action==='login')d.close();engine.accountAction(action,a,b);
    });
    d.querySelector('form').onsubmit=async e=>{e.preventDefault();const b=e.target.querySelector('button');b.disabled=true;try{await json('/api/accounts/label',{name:a.name,label:$('accountLabel').value});await engine.pollAccounts();a=engine.state().accounts.find(x=>x.name===a.name)||a;d.querySelector('.detail-identity').innerHTML=identity(a);$('accountNameStatus').textContent='Account name saved.';renderSendAccounts();}catch(err){$('accountNameStatus').textContent=err.message;}finally{b.disabled=false;}};
  }
  function exportCsv() {
    if (!analytics) return;
    const keys=['date','account','provider','model','attempts','completed','failed','interrupted','reported','input','output','cached','cacheWrite'];
    const cell=v=>'"'+String(v??'').replace(/^[=+@-]/,"'$&").replace(/"/g,'""')+'"';
    const csv=[keys.join(','),...analytics.rows.map(r=>keys.map(k=>cell(r[k])).join(','))].join('\r\n');
    const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'})); const a=document.createElement('a');a.href=url;a.download='x056-usage-'+new Date().toISOString().slice(0,10)+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  new MutationObserver(() => { const connected = !$('dot').classList.contains('off'); $('crConnection').textContent = connected ? 'Connected' : 'Reconnecting'; $('crConnection').classList.toggle('connected',connected); }).observe($('dot'),{attributes:true});
    // Modern destinations reuse the engine's working OAuth, plugin, MCP, and model handlers.
  const utilityHome=document.createElement('div');utilityHome.hidden=true;document.body.append(utilityHome);
  document.querySelectorAll('.pop').forEach(el=>utilityHome.append(el));
  const utility=document.createElement('dialog');utility.className='cr-dialog utility-dialog';utility.id='utilityDialog';document.body.append(utility);
  let utilityElement=null, settingSection='general', connectionSection='plugins', defaultProvider='claude', settingsHost=null;
  function closeUtility() {if(settingsHost!==preferences||preferences.open)settingsHost.querySelectorAll('.pop').forEach(el=>el.hidden=false);if(utility.open)utility.close();if(utilityElement){utilityElement.dispatchEvent(new Event('utilityclose'));utilityElement.hidden=true;utilityElement.classList.remove('integrated-pop');utilityHome.append(utilityElement);utilityElement=null;}}
  utility.addEventListener('close',()=>{if(!utility.open)closeUtility();});
  function openUtility(el) {
    if((settingsHost.contains(el)&&settingsHost.getClientRects().length)||$('automationContent').contains(el)){el.hidden=false;return;}
    if(settingsHost.contains(el))releaseSettings();
    const destinations={defaultsPop:'models',pluginsPop:'connections',mcpSrvPop:'connections',passkeyPop:'security'};
    if(destinations[el.id]){if(el.id==='pluginsPop')connectionSection='plugins';if(el.id==='mcpSrvPop')connectionSection='mcp';settings(destinations[el.id]);return;}
    if(el.id==='cronPop'){showSection('automations');return;}
    closeUtility();utilityElement=el;utility.classList.toggle('onboarding-dialog',el.id==='addAcctPop');
    const title=el.querySelector('h2')?.textContent||'Controls';utility.setAttribute('aria-label',title);
    utility.innerHTML=`<header><h2>${esc(title)}</h2><button class="cr-icon" aria-label="Close ${esc(title)}">${ic('x')}</button></header><div class="utility-body"></div>`;
    utility.querySelector('button').onclick=closeUtility;utility.querySelector('.utility-body').append(el);el.hidden=false;el.classList.add('integrated-pop');
    if(!utility.open)utility.showModal();
  }
  settingsHost=preferences;
  // Settings borrows real controls (the plugin, MCP and passkey pops, the display
  // fieldsets). Send them home before a surface is rewritten, so the dialog and the
  // Settings page can never both claim the same node.
  function releaseSettings(host) {
    host=host||settingsHost;
    if(host.contains(menu)){if(menu.matches(':popover-open'))menu.hidePopover();document.body.append(menu);}
    host.querySelectorAll('.pop').forEach(el=>{utilityHome.append(el);el.hidden=true;});
  }
  function unmountSettings() {if(settingsHost===preferences)return;releaseSettings();settingsHost.innerHTML='';settingsHost=preferences;}
  function mountControl(id,host,button) {const el=$(id);host.append(el);el.classList.add('integrated-pop');el.hidden=false;if(button)$(button).click();}
  /** Settings > Notifications: what reaches THIS device (stored on the
   *  gateway against its push endpoint), plus a test push. */
  function renderNotificationSettings(body){
    const push=engine.push;
    body.innerHTML=`<p class="settings-lead">What reaches this device when you are away. Questions, message approvals, failures and limits always do. The bell keeps everything, pushed or not.</p>
      <div class="setting-row"><span><strong>Notifications on this device</strong><small id="notifyState">Checking…</small></span><button class="cr-secondary" id="notifyEnable" hidden>Turn on</button></div>
      <fieldset id="notifyPrefs" class="notify-prefs" aria-label="Notification categories" disabled>
        <div class="setting-row"><label for="notifyNeeds"><strong>Needs you</strong><small>Questions, message approvals, failed turns, every account at its limit. Always on.</small></label><input type="checkbox" role="switch" class="setting-switch" id="notifyNeeds" checked disabled></div>
        <div class="setting-row"><label for="notifyFinished"><strong>Finished long turns I started</strong><small>Turns of 45 seconds or more, the end of an autopilot run, a parked turn</small></label><input type="checkbox" role="switch" class="setting-switch" id="notifyFinished"></div>
        <div class="setting-row"><label for="notifyAutomation"><strong>Automation and background</strong><small>Scheduled tasks, conversations messaging each other, delegates. Off: they stay in the bell.</small></label><input type="checkbox" role="switch" class="setting-switch" id="notifyAutomation"></div>
        <div class="setting-row"><label for="notifyQuiet"><strong>Quiet hours</strong><small>Nothing reaches this device between these times, urgent included</small></label><input type="checkbox" role="switch" class="setting-switch" id="notifyQuiet"></div>
        <div class="setting-row notify-quiet-times"><label for="notifyQuietStart">From</label><input type="time" id="notifyQuietStart" value="22:00"><label for="notifyQuietEnd">to</label><input type="time" id="notifyQuietEnd" value="07:00"></div>
      </fieldset>
      <div class="setting-row"><span><strong>Test</strong><small>One notification, to this device only</small></span><button class="cr-secondary" id="notifyTest" disabled>Send a test notification</button></div>
      <p id="notifyStatus" class="notify-status" role="status"></p>`;
    const status=t=>{if($('notifyStatus'))$('notifyStatus').textContent=t;};
    const fill=s=>{$('notifyFinished').checked=!!s.finished;$('notifyAutomation').checked=!!s.automation;$('notifyQuiet').checked=!!s.quietHours?.enabled;$('notifyQuietStart').value=s.quietHours?.start||'22:00';$('notifyQuietEnd').value=s.quietHours?.end||'07:00';$('notifyQuietStart').disabled=$('notifyQuietEnd').disabled=!s.quietHours?.enabled;};
    const load=async()=>{
      if(!body.isConnected)return;
      const state=$('notifyState'),enable=$('notifyEnable');
      if(!push||!push.supported()){state.textContent='This browser cannot receive push notifications. On iPhone or iPad, add x056 to the Home Screen first.';return;}
      if(push.permission()==='denied'){state.textContent='Blocked in this browser’s site settings.';return;}
      const ep=await push.endpoint();
      if(!body.isConnected)return;
      if(!ep){state.textContent='Off. The bell still collects everything.';enable.hidden=false;return;}
      state.textContent='On';enable.hidden=true;
      try{const s=await push.settings();if(!body.isConnected||!s)return;fill(s);$('notifyPrefs').disabled=false;$('notifyTest').disabled=false;}
      catch(e){status('Could not load this device’s settings. '+e.message);}
    };
    const save=async()=>{
      const q={enabled:$('notifyQuiet').checked,start:$('notifyQuietStart').value||'22:00',end:$('notifyQuietEnd').value||'07:00'};
      $('notifyQuietStart').disabled=$('notifyQuietEnd').disabled=!q.enabled;
      try{fill(await push.saveSettings({finished:$('notifyFinished').checked,automation:$('notifyAutomation').checked,quietHours:q}));status('Saved for this device.');}
      catch(e){status(e.message);}
    };
    ['notifyFinished','notifyAutomation','notifyQuiet','notifyQuietStart','notifyQuietEnd'].forEach(id=>$(id).addEventListener('change',save));
    $('notifyEnable').onclick=async()=>{status('');try{await push.enable();}catch{}load();};
    $('notifyTest').onclick=async e=>{const b=e.currentTarget;b.disabled=true;status('Sending…');try{await push.test();status('Sent. It should arrive in a few seconds.');}catch(err){status(err.message);}finally{b.disabled=false;}};
    load();
  }
  // Settings > Storage: the sweeper's runs, the manifest waiting for approval
  // (approved with a passkey, never by an agent), and what it protects.
  const STORAGE_RULES={A1:'Dependencies in finished worktrees',A2:'Build caches in finished worktrees',A3:'Container caches',A4:'Docker build cache',M1:'Dependencies and caches in idle checkouts',M2:'Ignored build outputs',M3:'Whole finished worktrees',M4:'Docker containers, images and volumes',M5:'Large old /tmp directories'};
  const storageSize=n=>{n=Number(n)||0;if(n<=0)return '0 B';const u=['B','KB','MB','GB','TB'];let i=0;while(n>=1024&&i<u.length-1){n/=1024;i++;}return (n>=10||!i?Math.round(n):n.toFixed(1))+' '+u[i];};
  const storageWhen=t=>new Date(t).toLocaleString([], {dateStyle:'medium',timeStyle:'short'});
  const storageMode={auto:'Automatic','dry-run':'Dry run',approved:'Approved'};
  let storagePoll=null;
  async function renderStorageSettings(note) {
    const host=$('storageSettings');if(!host)return;
    let status,manifest,keys;
    try{[status,{manifest},keys]=await Promise.all([json('/api/storage'),json('/api/storage/manifest'),json('/api/storage/approvers')]);}
    catch(e){if(host.isConnected)host.textContent=e.message;return;}
    if(!host.isConnected||settingSection!=='storage')return;
    host.removeAttribute('role');
    const sched=status.schedule||{},running=status.running,runs=status.runs||[];
    const pending=manifest?manifest.items.filter(i=>!(manifest.executed||{})[i.id]):[];
    const groups={};for(const i of pending)(groups[i.rule]||(groups[i.rule]=[])).push(i);
    const expired=manifest&&manifest.expiresAt<Date.now();
    // A data volume (a database or object store, by its name) says so once, in
    // its reason, and wears a warning tag. Group select-all skips it: it can
    // only be ticked on its own row. "May hold data" is for volumes the sweeper
    // could not place, never for a recognised cache.
    const holdNote=i=>i.mayHoldData&&!i.dataVolume&&!(i.evidence&&i.evidence.looksLikeCache)&&!/may hold data/.test(i.reason||'')?' · may hold data':'';
    const item=i=>`<label class="setting-row storage-item${i.dataVolume?' storage-data':''}"><span><strong>${esc(i.target)}${i.dataVolume?'<span class="storage-tag">Data volume</span>':''}</strong><small>${esc(i.reason)} · ${storageSize(i.bytes)}${i.locked?' · locked worktree':''}${holdNote(i)}${i.executable?'':' · not approvable'}</small></span><input type="checkbox" data-storage-item="${esc(i.id)}" data-bytes="${Number(i.bytes)||0}"${i.dataVolume?' data-storage-data':''} aria-label="Select ${esc(i.target)}${i.dataVolume?' (data volume)':''}" ${i.executable&&!expired?'':'disabled'}></label>`;
    host.innerHTML=`<p>${sched.enabled?'Every day at '+esc(sched.at)+' ('+esc(sched.tz)+'), the sweeper removes':'The daily run is off. When it is on, the sweeper removes'} only what can be rebuilt: dependencies and caches of finished worktrees, container caches and old Docker build cache. Everything else is listed here and waits for you.</p>
      <div class="setting-row"><span><strong>Dry run</strong><small>List what would go. Nothing is deleted.</small></span><button class="cr-secondary" id="storageDryRun" ${running?'disabled':''}>${running?'Running…':'Run dry run'}</button></div>
      <p id="storageStatus" role="status">${esc(note||(running?(storageMode[running.mode]||running.mode)+' run in progress · '+running.phase:''))}</p>
      <h3>Last runs</h3>${runs.length?runs.slice(0,8).map(r=>`<div class="setting-row storage-run"><span><strong>${esc(storageWhen(r.startedAt))}</strong><small>${esc(storageMode[r.mode]||r.mode)} · ${r.mode==='dry-run'?r.items+' found':r.deleted+' deleted, '+r.skipped+' skipped'}${r.aborted?' · stopped: '+esc(r.aborted):''}</small></span><span>${r.mode==='dry-run'?'':storageSize(r.reclaimedBytes)+' reclaimed'}</span></div>`).join(''):'<p>No runs yet.</p>'}
      <h3>Waiting for approval</h3>${manifest?`<p>From the run of ${esc(storageWhen(manifest.createdAt))}${expired?' · expired: run a new dry run':' · expires '+esc(storageWhen(manifest.expiresAt))}${manifest.truncated?' · the scan stopped early, so this list is partial':''}.</p>`:'<p>No manifest yet. Run a dry run to make one.</p>'}
      ${Object.keys(groups).sort().map(rule=>`<fieldset class="storage-group" data-rule="${rule}"><legend><label><input type="checkbox" data-storage-all="${rule}" ${groups[rule].some(i=>i.executable&&!i.dataVolume)&&!expired?'':'disabled'}> <span>${esc(STORAGE_RULES[rule]||rule)} · ${groups[rule].length} · ${storageSize(groups[rule].reduce((n,i)=>n+(Number(i.bytes)||0),0))}<small class="storage-group-note" hidden></small></span></label></legend>${groups[rule].map(item).join('')}</fieldset>`).join('')}
      ${pending.length?`<div class="cr-dialog-actions"><button class="cr-primary" id="storageApprove" disabled>Approve selected</button><p id="storageSelected">Nothing selected</p></div>`:manifest?'<p>Nothing is waiting.</p>':''}
      ${manifest&&manifest.protected.length?`<details id="storageProtected"><summary>Protected · ${manifest.protected.length}</summary>${manifest.protected.map(p=>`<div class="setting-row storage-item"><span><strong>${esc(p.target)}</strong><small>${esc(p.reason)}</small></span><span>${p.bytes==null?'':storageSize(p.bytes)}</span></div>`).join('')}</details>`:''}
      <details id="storageApprovers"><summary>Passkeys that can approve · ${status.approvers||0}</summary><p>An approval needs a fresh passkey check. Passkeys registered before 26 Oct 2026 can approve; one added later can only after a passkey that already can allows it.${status.approvers?'':' No passkey can approve right now, so nothing can be approved.'}</p>${(keys.passkeys||[]).map(k=>`<div class="setting-row"><span><strong>${esc(k.label)}</strong><small>${k.approver?'Can approve':'Cannot approve yet'}</small></span>${k.approver?'':`<button class="cr-secondary" data-storage-allow="${esc(k.id)}">Allow</button>`}</div>`).join('')||'<p>No passkeys. Add one in Settings > Security.</p>'}</details>`;
    const say=t=>{const el=$('storageStatus');if(el)el.textContent=t;};
    const boxes=()=>[...host.querySelectorAll('[data-storage-item]:not(:disabled)')];
    const sync=()=>{
      const on=boxes().filter(b=>b.checked),total=on.reduce((n,b)=>n+Number(b.dataset.bytes),0);
      if($('storageApprove'))$('storageApprove').disabled=!on.length;
      if($('storageSelected'))$('storageSelected').textContent=on.length?on.length+' selected · '+storageSize(total):'Nothing selected';
      host.querySelectorAll('[data-storage-all]').forEach(all=>{
        const inGroup=boxes().filter(b=>b.closest('fieldset')===all.closest('fieldset')),g=inGroup.filter(b=>!b.hasAttribute('data-storage-data'));
        all.checked=g.length>0&&g.every(b=>b.checked);all.indeterminate=inGroup.some(b=>b.checked)&&!all.checked;
        // Select-all left a data volume out: say so beside the group's total.
        const skipped=all.checked&&inGroup.some(b=>b.hasAttribute('data-storage-data')&&!b.checked),note=all.closest('label').querySelector('.storage-group-note');
        if(note){note.hidden=!skipped;note.textContent=skipped?inGroup.filter(b=>b.checked).length+' of '+inGroup.length+' selected, data volumes excluded':'';}
      });
    };
    host.querySelectorAll('[data-storage-item]').forEach(b=>b.onchange=sync);
    // Ticking a group never ticks its data volumes; unticking clears the whole group.
    host.querySelectorAll('[data-storage-all]').forEach(all=>all.onchange=()=>{boxes().filter(b=>b.closest('fieldset')===all.closest('fieldset')&&!(all.checked&&b.hasAttribute('data-storage-data'))).forEach(b=>b.checked=all.checked);sync();});
    const watch=()=>{clearTimeout(storagePoll);storagePoll=setTimeout(async()=>{if(!$('storageSettings'))return;try{const st=await json('/api/storage');if(st.running){watch();say((storageMode[st.running.mode]||st.running.mode)+' run in progress · '+st.running.phase);return;}const r=(st.runs||[])[0];renderStorageSettings(r?(storageMode[r.mode]||r.mode)+' run finished: '+(r.mode==='dry-run'?r.items+' items found.':r.deleted+' deleted, '+r.skipped+' skipped, '+storageSize(r.reclaimedBytes)+' reclaimed.'):'');}catch(e){say(e.message);}},2000);};
    if(running)watch();
    $('storageDryRun').onclick=async e=>{e.currentTarget.disabled=true;try{await json('/api/storage/sweep',{dryRun:true});say('Dry run started. This can take several minutes.');watch();}catch(err){say(err.message);e.currentTarget.disabled=false;}};
    const passkey=async(options)=>{if(typeof SimpleWebAuthnBrowser==='undefined')throw new Error('The passkey library did not load.');return SimpleWebAuthnBrowser.startAuthentication({optionsJSON:options});};
    if($('storageApprove'))$('storageApprove').onclick=async()=>{
      const on=boxes().filter(b=>b.checked),total=on.reduce((n,b)=>n+Number(b.dataset.bytes),0);
      if(!on.length)return;
      if(!await engine.confirm({title:'Delete '+on.length+' item'+(on.length===1?'':'s')+'?',message:'About '+storageSize(total)+'. Each item is checked again right before it is deleted; anything that changed is skipped. Your passkey confirms it next.',confirmText:'Continue',danger:true}))return;
      const body={manifestId:manifest.id,digest:manifest.digest,itemIds:on.map(b=>b.dataset.storageItem)};
      $('storageApprove').disabled=true;
      try{
        say('Waiting for your passkey…');
        const o=await json('/api/storage/approve/options',body);
        const response=await passkey(o.options);
        const r=await json('/api/storage/approve',{...body,flowId:o.flowId,response});
        say('Approved. Deleting '+r.items+' item'+(r.items===1?'':'s')+'…');watch();
      }catch(err){say(err&&err.name==='NotAllowedError'?'Passkey check cancelled. Nothing was deleted.':(err.message||'Approval failed')+' Nothing was deleted.');sync();}
    };
    host.querySelectorAll('[data-storage-allow]').forEach(b=>b.onclick=async()=>{
      try{const o=await json('/api/storage/approvers/options',{credentialId:b.dataset.storageAllow});const response=await passkey(o.options);await json('/api/storage/approvers',{credentialId:b.dataset.storageAllow,flowId:o.flowId,response});renderStorageSettings('That passkey can approve now.');}
      catch(err){say(err.message||'Could not allow that passkey');}
    });
    sync();
  }
  function settingsTab(tab,host) {
    if(typeof tab!=='string')tab='general';settingSection=tab;
    if(host&&host!==settingsHost){releaseSettings();settingsHost.innerHTML='';settingsHost=host;settingsHost.classList.add('settings-surface');}
    releaseSettings();
    const inline=settingsHost!==preferences;
    if(inline)settingsHost.innerHTML=`<h2 class="sr-only">${{general:'General',notifications:'Notifications',models:'Model defaults',routing:'Account routing',memory:'Memory',connections:'Connections',security:'Security',storage:'Storage'}[tab]||'Settings'}</h2><div id="settingsBody"></div>`;
    else preferences.innerHTML=`<div class="settings-shell"><nav class="settings-nav" aria-label="Settings"><h2>Settings</h2>${[['general','controls','General'],['notifications','bell','Notifications'],['models','sparkles','Models'],['routing','route','Routing'],['memory','snippet','Memory'],['connections','plug','Connections'],['security','key','Security'],['storage','archive','Storage']].map(([id,icon,label])=>`<button data-settings="${id}" aria-current="${id===tab?'page':'false'}">${ic(icon)}<span>${label}</span></button>`).join('')}</nav><section class="settings-content"><header><h2>${{general:'General',notifications:'Notifications',models:'Model defaults',routing:'Account routing',memory:'Memory',connections:'Connections',security:'Security',storage:'Storage'}[tab]}</h2><button class="cr-icon" data-close-settings aria-label="Close settings">${ic('x')}</button></header><div id="settingsBody"></div></section></div>`;
    if(!inline){
      preferences.querySelector('[data-close-settings]').onclick=()=>preferences.close();
      preferences.querySelectorAll('[data-settings]').forEach(b=>b.onclick=()=>settingsTab(b.dataset.settings));
    }
    const body=$('settingsBody');
    if(tab==='general'){
      body.innerHTML=`<h3>Appearance</h3><div class="theme-choices">${[['system','auto','Follow device'],['light','sun','Light'],['dark','moon','Dark']].map(([v,i,t])=>`<button data-theme-choice="${v}" aria-pressed="${engine.theme()===v}">${ic(i)}<span>${t}</span></button>`).join('')}</div><section class="stage-settings"><h3>Conversation labels</h3>${segmented('conversationLabelOrder',[['conversation','Conversation first'],['project','Project first']],conversationLabelOrder,'Conversation label order')}<p>Choose which name leads in conversation lists and details. Saved on this device.</p></section><section class="stage-settings"><h3>Desktop conversation switcher</h3>${segmented('stageMode',[['pinned','Pinned only'],['recent','Recent chats'],['smart','Smart']],stageMode,'Conversation switcher mode')}<p id="stageModeHelp"></p></section><section class="stage-settings recent-settings"><h3>Control room recents</h3><div class="setting-row"><label for="recentActivityWindow"><strong>Activity window</strong><small>Use the latest message or newly created time</small></label><select id="recentActivityWindow"><option value="1">Past day</option><option value="7">Past 7 days</option><option value="30">Past 30 days</option><option value="0">Any time</option></select></div><div class="setting-row"><label for="recentMaximum"><strong>Maximum conversations</strong><small>Search still finds older conversations</small></label><select id="recentMaximum"><option value="10">10</option><option value="20">20</option><option value="50">50</option></select></div></section><div class="setting-row"><span><strong>Conversation titles</strong><small>Automatic naming and saved title suggestions</small></span><button class="cr-secondary" id="settingsTitles">Manage</button></div><div class="setting-row"><span><strong>Notifications</strong><small>Messages and requests that need your attention</small></span><button class="cr-secondary" id="settingsNotify">Manage</button></div><div class="setting-row"><span><strong>Keyboard shortcuts</strong><small>Navigate and send messages from your keyboard</small></span><button class="cr-secondary" id="settingsShortcuts">View shortcuts</button></div>`;
      const stageHelp=()=>{$('stageModeHelp').textContent=stageMode==='pinned'?'Only chats you pin appear in the bubbles. The separate running indicator stays visible.':stageMode==='smart'?'Pinned chats, then requests for input, unread replies, running work, and your last few chats. Up to 8 chats, plus any extra pins. Dismiss any chat to remove it.':'Recent and running chats appear in the bubbles. The separate running indicator is hidden on desktop.';};stageHelp();wireSegment('conversationLabelOrder',setConversationLabelOrder);wireSegment('stageMode',value=>{setStageMode(value);stageHelp();});
      $('stageMode').before(Object.assign(document.createElement('div'),{className:'setting-row stage-visibility',innerHTML:'<label for="stageVisible"><strong>Floating conversation switcher</strong><small>Show conversation bubbles on this device.</small></label><input type="checkbox" role="switch" class="setting-switch" id="stageVisible" '+(stageHidden?'':'checked')+'>'}));
      $('stageMode').querySelectorAll('button').forEach(b=>b.disabled=stageHidden);
      $('stageVisible').onchange=e=>setStageHidden(!e.target.checked);
      $('recentActivityWindow').value=String(recentPreferences.days);$('recentMaximum').value=String(recentPreferences.max);
      for(const id of ['recentActivityWindow','recentMaximum'])$(id).onchange=()=>{recentPreferences={days:Number($('recentActivityWindow').value),max:Number($('recentMaximum').value)};recentLimit=Math.min(10,recentPreferences.max);try{localStorage.setItem('x056_recent_preferences',JSON.stringify(recentPreferences));}catch{toast('This browser could not save recent settings.');}renderBoard();};
      body.querySelectorAll('[data-theme-choice]').forEach(b=>b.onclick=()=>{engine.setTheme(b.dataset.themeChoice);syncTheme();body.querySelectorAll('[data-theme-choice]').forEach(x=>x.setAttribute('aria-pressed',String(x===b)));});
      on('settingsTitles',showTitleSettings);on('settingsNotify',()=>settingsTab('notifications'));on('settingsShortcuts',()=>$('shortcutsBtn').click());
    } else if(tab==='notifications') {
      renderNotificationSettings(body);
    } else if(tab==='models') {
      body.innerHTML=segmented('defaultProvider',[['claude','Claude'],['codex','ChatGPT']],defaultProvider,'Model defaults provider')+'<p>Choose the effort selected when you pick a model. Changes sync across your devices.</p><form id="modelDefaultsForm"><div id="modelDefaultRows">Loading defaults…</div><div class="cr-dialog-actions"><button class="cr-primary" disabled>Save defaults</button></div><p id="modelDefaultStatus" role="status"></p></form>';
      wireSegment('defaultProvider',value=>{defaultProvider=value;settingsTab('models');});
      const selected=defaultProvider,form=$('modelDefaultsForm'),options=engine.defaultModelOptions(selected);
      json('/api/settings').then(data=>{
        if(!form.isConnected||selected!==defaultProvider)return;
        $('modelDefaultRows').innerHTML=options.map(m=>`<label class="setting-row"><strong>${esc(m.label)}</strong><select data-model="${esc(m.value)}" aria-label="Effort for ${esc(m.label)}">${m.efforts.map(e=>`<option value="${esc(e.value)}" ${data.modelEffort?.[m.value]===e.value?'selected':''}>${esc(e.label)}</option>`).join('')}</select></label>`).join('')||'<p>No model catalog is available. Connect an account and refresh to load its supported models.</p>';
        form.querySelector('button').disabled=!options.length;
      }).catch(e=>{if(form.isConnected)$('modelDefaultRows').textContent=e.message;});
      form.onsubmit=async e=>{e.preventDefault();const button=form.querySelector('button');button.disabled=true;try{const current=await json('/api/settings'),map={...current.modelEffort};form.querySelectorAll('[data-model]').forEach(select=>{if(select.value)map[select.dataset.model]=select.value;else delete map[select.dataset.model];});await json('/api/settings/model-effort',{modelEffort:map});if(form.isConnected)$('modelDefaultStatus').textContent='Model defaults saved.';}catch(err){if(form.isConnected)$('modelDefaultStatus').textContent=err.message;}finally{if(form.isConnected)button.disabled=false;}};
    }
    else if(tab==='connections') {
      body.innerHTML=segmented('connectionType',[['plugins','Plugins'],['mcp','MCP servers']],connectionSection,'Connection type')+'<div id="connectionControls"></div>';
      wireSegment('connectionType',v=>{connectionSection=v;settingsTab('connections');});
      mountControl(connectionSection==='plugins'?'pluginsPop':'mcpSrvPop',$('connectionControls'),connectionSection==='plugins'?'pluginsBtn':'mcpSrvBtn');
    } else if(tab==='memory') {
      body.innerHTML='<p>What conversations remember between turns. Changes apply to the next turn.</p><div id="memorySettingsBody" role="status">Loading…</div>';
      renderMemorySettingsPage();
    } else if(tab==='storage') {
      body.innerHTML='<div id="storageSettings" role="status">Loading…</div>';
      renderStorageSettings();
    } else if(tab==='security') {
      body.innerHTML='<h3>Passkeys</h3><p>Use your device to sign in with Face ID, Touch ID, or a security key.</p><div id="securityControls"></div><div class="setting-row"><span><strong>Sign out</strong><small>End your panel session on this browser</small></span><button class="cr-secondary" id="settingsLogout">Sign out</button></div>';
      mountControl('passkeyPop',$('securityControls'),'passkeyBtn');on('settingsLogout',()=>$('tokenBtn').click());
    } else if(tab==='routing'){
      body.innerHTML='<p>Choose how new turns use each provider’s accounts. Priority also breaks ties and orders fallback accounts.</p><div id="routingSettings" role="status">Loading routing…</div>';
      json('/api/accounts/routing').then(policy=>{routing=policy;if(settingSection!=='routing'||!$('routingSettings'))return;renderRoutingSettings(policy);}).catch(e=>{if($('routingSettings'))$('routingSettings').textContent=e.message;});
    }
  }
  const strategyLabels={'sticky':'Stay on current','priority':'Priority order','round-robin':'Round robin','least-busy':'Least busy','wait':'Wait for reset'};
  const strategyHelp={'sticky':'Keep the current account until it becomes unavailable, then use the next available account.','priority':'Start each turn on the highest-priority available account.','round-robin':'Rotate through available accounts on each new turn.','least-busy':'Use the account with the fewest active conversation turns. Priority breaks ties.','wait':'Keep the current account. If it hits a limit, wait and retry when the reset time arrives. Stop cancels the wait.'};
  function renderRoutingSettings(policy) {
    const host=$('routingSettings');if(!host)return;
    host.innerHTML=['codex','claude'].map(provider=>{
      const accounts=engine.state().accounts.filter(a=>a.provider===provider),saved=policy.policies?.[provider]||{strategy:policy.autoSwitch[provider]?'sticky':'wait',order:accounts.map(a=>a.name)};
      const order=[...new Set([...saved.order,...accounts.map(a=>a.name)])].filter(n=>accounts.some(a=>a.name===n));
      return `<form class="routing-policy" data-provider="${provider}"><header><h3>${providerName(provider)}</h3><span>${accounts.length} accounts</span></header><div class="setting-row"><label for="allowCredits-${provider}"><strong>Use extra credits when the plan is used up</strong><small>${provider==='codex'?'Continues on ChatGPT credits bought for the workspace.':'Continues on claude.ai extra usage, if the account has claimed it.'} Off by default.</small></label><input type="checkbox" role="switch" class="setting-switch" id="allowCredits-${provider}" data-allow-credits="${provider}" ${policy.policies?.[provider]?.allowCredits?'checked':''}></div><label class="routing-strategy-label">Load balancing<select data-strategy aria-label="${providerName(provider)} load balancing">${Object.entries(strategyLabels).map(([k,v])=>`<option value="${k}" ${k===saved.strategy?'selected':''}>${v}</option>`).join('')}</select></label><p data-strategy-help>${strategyHelp[saved.strategy]}</p><ol class="routing-order">${order.map((name,i)=>{const a=accounts.find(a=>a.name===name);return `<li data-account="${esc(name)}"><span class="routing-rank">${i+1}</span><span class="cr-identity">${identity(a)}</span><small>${policy.loads?.[name]||0} active</small><button type="button" class="cr-icon" data-move="-1" aria-label="Move ${esc(accountName(a))} up" ${i===0?'disabled':''}>${ic('up')}</button><button type="button" class="cr-icon" data-move="1" aria-label="Move ${esc(accountName(a))} down" ${i===order.length-1?'disabled':''}>${ic('down')}</button></li>`;}).join('')}</ol><footer><span data-save-status role="status"></span><button class="cr-primary" ${accounts.length?'':'disabled'}>Save routing</button></footer></form>`;
    }).join('');
    wireCreditSwitches(host);
    host.querySelectorAll('form').forEach(form=>{
      const select=form.querySelector('[data-strategy]'),status=form.querySelector('[data-save-status]');
      select.onchange=()=>{form.querySelector('[data-strategy-help]').textContent=strategyHelp[select.value];status.textContent='Unsaved changes';};
      form.querySelectorAll('[data-move]').forEach(button=>button.onclick=()=>{
        const row=button.closest('li'),list=row.parentElement;
        if(button.dataset.move==='-1'&&row.previousElementSibling)list.insertBefore(row,row.previousElementSibling);
        else if(button.dataset.move==='1'&&row.nextElementSibling)list.insertBefore(row.nextElementSibling,row);
        [...list.children].forEach((li,i)=>{li.querySelector('.routing-rank').textContent=i+1;li.querySelector('[data-move="-1"]').disabled=i===0;li.querySelector('[data-move="1"]').disabled=i===list.children.length-1;});
        status.textContent='Unsaved changes';button.focus();
      });
      form.onsubmit=async e=>{e.preventDefault();const controls=[...form.querySelectorAll('button,select')],disabled=controls.map(c=>c.disabled);controls.forEach(c=>c.disabled=true);status.textContent='Saving…';
        try{routing=await json('/api/accounts/routing',{provider:form.dataset.provider,strategy:select.value,order:[...form.querySelectorAll('[data-account]')].map(li=>li.dataset.account)});await engine.pollAccounts();renderAccountRows();status.textContent='Routing saved';}
        catch(err){status.textContent=err.message;}
        finally{controls.forEach((c,i)=>c.disabled=disabled[i]);}
      };
    });
  }
  preferences.classList.add('settings-dialog','settings-surface');
  mountControl('cronPop',$('automationContent'));
  const menu=document.createElement('div');menu.id='controlMenu';menu.className='control-menu';menu.setAttribute('popover','auto');menu.setAttribute('role','menu');document.body.append(menu);
  let menuAnchor=null;
  document.addEventListener('pointerdown',e=>{if(menu.getAttribute('popover')==='manual'&&menu.matches(':popover-open')&&!menu.contains(e.target))menu.hidePopover();});
  function openMenu(anchor,items,point) {
    if(menu.matches(':popover-open'))menu.hidePopover();
    menu.setAttribute('popover',point?'manual':'auto');
    menuAnchor=anchor; (anchor.closest('dialog')||document.body).append(menu);
    menu.innerHTML=items.map((it,i)=>it.heading?`<div class="menu-heading" role="presentation">${esc(it.heading)}</div>`:`<button role="menuitem" data-menu-item="${i}" ${it.disabled?'disabled':''} ${it.danger?'class="danger"':''}>${ic(it.icon)}<span>${esc(it.label)}</span>${it.checked?ic('check'):''}</button>`).join('');
    menu.querySelectorAll('button').forEach(b=>b.onclick=()=>{menu.hidePopover();items[Number(b.dataset.menuItem)].run();});
    // Measure in the top layer, then choose a side that leaves the trigger clear.
    const rect=anchor.getBoundingClientRect(),below=innerHeight-rect.bottom-15,above=rect.top-15;
    menu.style.maxHeight='calc(100dvh - 16px)';
    menu.showPopover();
    const opensAbove=!point&&below<menu.scrollHeight&&above>below;
    menu.style.maxHeight=Math.max(0,point?innerHeight-16:opensAbove?above:below)+'px';
    menu.style.left=Math.max(8,Math.min(innerWidth-menu.offsetWidth-8,point?point.x:rect.right-menu.offsetWidth))+'px';
    menu.style.top=Math.max(8,Math.min(innerHeight-menu.offsetHeight-8,point?point.y:opensAbove?rect.top-menu.offsetHeight-7:rect.bottom+7))+'px';
    menu.querySelector('button:not(:disabled)')?.focus();
  }
  menu.addEventListener('keydown',e=>{const items=[...menu.querySelectorAll('button:not(:disabled)')],index=items.indexOf(document.activeElement);if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){e.preventDefault();items[e.key==='Home'?0:e.key==='End'?items.length-1:(index+(e.key==='ArrowDown'?1:-1)+items.length)%items.length]?.focus();}if(e.key==='Escape'){e.preventDefault();e.stopPropagation();menu.hidePopover();menuAnchor?.focus();}if(e.key==='Tab')menu.hidePopover();});
  const dismissMenu=()=>{if(menu.matches(':popover-open'))menu.hidePopover();};
  window.addEventListener('resize',dismissMenu);
  document.addEventListener('scroll',e=>{if(!menu.contains(e.target))dismissMenu();},true);
  function syncTheme(){const name=engine.theme();$('crTheme').innerHTML=ic({system:'auto',light:'sun',dark:'moon'}[name]);$('crTheme').ariaLabel='Appearance: '+(name==='system'?'Follow device theme':name);}
  function setProjectDismissed(id,value){
    dismissedProjects=dismissedProjects.filter(x=>x!==id);if(value)dismissedProjects.push(id);
    try{localStorage.setItem('x056_dismissed_projects',JSON.stringify(dismissedProjects));}catch{toast('This browser could not save dismissed projects.');}
    if(value&&selectedProject===id)selectedProject='';
    try{localStorage.setItem('x056_project_scope',selectedProject);}catch{}
    refresh();toast(value?'Project dismissed.':'Project restored.',()=>setProjectDismissed(id,!value));
  }
  window.addEventListener('storage',e=>{if(e.key!=='x056_dismissed_projects')return;try{const value=JSON.parse(e.newValue||'[]');if(Array.isArray(value)){dismissedProjects=value.filter(x=>typeof x==='string');if(dismissedProjects.includes(selectedProject))selectedProject='';refresh();}}catch{}});
  function projectMenu(anchor,id,point){
    const project=engine.state().projects.find(p=>p.id===id);if(!project)return;
    openMenu(anchor,[{label:'New conversation',icon:'plus',disabled:!!project.archivedAt,run:()=>engine.newConversation(id)},{label:'Rename project',icon:'edit',run:()=>engine.renameProject(id)},...(window.rcProjectSpaces?.enabled()&&project.kind!=='chat'?[{label:project.archivedAt?'Restore Work project':'Archive Work project',icon:'folder',run:async()=>{if(!await engine.confirm({title:project.archivedAt?'Restore Work project?':'Archive Work project?',message:project.archivedAt?'Retained conversations become available. Queues and automations still need review.':'Pause this repository’s conversations wherever they are organized. Chats and reference links remain independent.'}))return;try{await workspaceRequest('project-spaces/executions/'+encodeURIComponent(id)+'/archive',{expectedRevision:project.revision||0,operationId:crypto.randomUUID(),archived:!project.archivedAt});await engine.reloadProjects();refresh();}catch(e){toast(e.message);}}}]:[]),{label:dismissedProjects.includes(id)?'Restore project':'Dismiss project',icon:'x',run:()=>setProjectDismissed(id,!dismissedProjects.includes(id))}],point);
  }
  function rowConversationMenu(anchor,pid,sid,point){
    const s=engine.state(),p=s.projects.find(p=>p.id===pid),c=p?.conversations?.find(c=>c.sessionId===sid);if(!c)return;
    const running=!!s.running[pid]?.[sid],unread=!!s.notifications[stageKey(pid,sid)];
    openMenu(anchor,[
      {label:'Open conversation',icon:'chat',run:()=>openConversation({dataset:{project:pid,session:sid}})},
      {label:'Rename conversation',icon:'edit',run:()=>engine.renameConversation(pid,sid)},
      {label:'Suggest another title',icon:'sparkles',run:()=>showTitleSuggestions([{projectId:pid,sessionId:sid}])},
      {label:isStagePinned(pid,sid)?'Unpin conversation':'Pin conversation',icon:'pin',run:()=>pinStage(pid,sid,!isStagePinned(pid,sid))},
      {label:unread?'Mark as read':'Mark as unread',icon:'bell',run:()=>{engine.setConversationUnread(pid,sid,!unread);refresh();}},
      {label:recentDismissed.includes(stageKey(pid,sid))?'Restore to recents':'Dismiss from recents',icon:'history',run:()=>recentDismissed.includes(stageKey(pid,sid))?restoreRecent(pid,sid):dismissRecent(pid,sid)},
      {label:'Conversation results',icon:'results',run:()=>showResults({projectId:pid,sessionId:sid})},{label:'Routing & accounts',icon:'route',disabled:!sid,run:()=>showRouting({projectId:pid,sessionId:sid})},{label:'Continue with another provider',icon:'switch',disabled:!sid||engine.state().projects.find(p=>p.id===pid)?.kind==='chat',run:()=>showHandoff({projectId:pid,sessionId:sid})},{label:'Conversation memory',icon:'snippet',run:()=>showMemoryContext({projectId:pid,sessionId:sid})},{label:'Message delivery',icon:'send',run:engine.showDelivery},{label:'Copy conversation ID',icon:'copy',run:()=>navigator.clipboard.writeText(sid).then(()=>toast('Conversation ID copied.')).catch(()=>toast('Could not copy the conversation ID.'))},
      ...(running?[{label:'Stop turn',icon:'stop',run:async()=>{try{await json('/api/sessions/current/stop',{projectId:pid,sessionId:sid});toast('Stopping turn.');}catch(e){toast(e.message);}}}]:[]),
      ...(c.worktree&&engine.removeWorktree?[{label:'Remove worktree…',icon:'trash',disabled:running,run:()=>engine.removeWorktree(pid,sid)}]:[]),
      {label:'Remove from panel',icon:'trash',disabled:running,run:()=>engine.removeConversation(pid,sid)},
    ],point);
  }
  // Every list that shows a conversation opens the same menu. Rows carry either data-project/data-session
  // (the board) or data-conv-project/data-conv-session (project pages, the /chat list; project-spaces.js, rc-chat.js).
  const CONV_ROW='.cr-task,.stage-conversation,.automation-ap-open,.automation-work-open,.running-conversation,[data-conversation-menu],[data-conv-project]';
  const convIds=row=>row.dataset.convProject?[row.dataset.convProject,row.dataset.convSession]:[row.dataset.project,row.dataset.session||row.dataset.conversationMenu];
  document.addEventListener('contextmenu',e=>{
    const row=e.target.closest(CONV_ROW),project=e.target.closest('.cr-project-link[data-scope]');
    if(row){e.preventDefault();e.stopPropagation();rowConversationMenu(row,...convIds(row),{x:e.clientX,y:e.clientY});}
    else if(project?.dataset.scope){e.preventDefault();e.stopPropagation();projectMenu(project,project.dataset.scope,{x:e.clientX,y:e.clientY});}
  });
  // Touch has no right-click (iOS fires no contextmenu): a 500 ms hold opens the menu, and the click that
  // follows the release is swallowed so the row's link does not also navigate.
  {
    let timer=0,start=null,fired=false;
    const cancel=()=>{clearTimeout(timer);timer=0;};
    document.addEventListener('touchstart',e=>{
      cancel();fired=false;
      const row=e.touches.length===1&&e.target.closest(CONV_ROW);
      if(!row||row.matches('[data-conversation-menu]'))return;
      const t=e.touches[0];start={x:t.clientX,y:t.clientY};
      timer=setTimeout(()=>{timer=0;fired=true;rowConversationMenu(row,...convIds(row),start);},500);
    },{passive:true});
    document.addEventListener('touchmove',e=>{const t=e.touches[0];if(timer&&start&&t&&Math.hypot(t.clientX-start.x,t.clientY-start.y)>10)cancel();},{passive:true});
    document.addEventListener('touchend',cancel,{passive:true});document.addEventListener('touchcancel',cancel,{passive:true});
    document.addEventListener('click',e=>{if(fired){fired=false;e.preventDefault();e.stopPropagation();}},true);
  }
  document.addEventListener('click',e=>{const button=e.target.closest('[data-conversation-menu]');if(button)rowConversationMenu(button,button.dataset.project,button.dataset.conversationMenu);});
  $('crScopeActions').onclick=e=>projectMenu(e.currentTarget,selectedProject);
  $('projTitle').onclick=()=>engine.renameConversation();
  function themeMenu(anchor){openMenu(anchor,[['system','auto','Follow device theme'],['light','sun','Light'],['dark','moon','Dark']].map(([value,icon,label])=>({label,icon,checked:engine.theme()===value,run:()=>{engine.setTheme(value);syncTheme();}})));}
  // The bell: the same notice words a push would carry (server/notices.ts),
  // needing-you first, then recent, then the quiet ones under "Earlier".
  function notificationEntries(){
    const s=engine.state(),fallback={question:'Needs your answer',failed:'Failed',parked:'Paused',finished:'Finished'};
    const out=cards().filter(x=>(x.unread||x.status==='question'&&!x.stale)&&!hiddenBotNotice(x,s)).map(x=>{
      const held=s.notices?.[x.k],n=held?.notice,q=x.status==='question'&&!x.stale?s.questions[x.c.sessionId]:null;
      const tier=q?'urgent':n?.tier||(x.status==='failed'?'urgent':'quiet');
      const title=n?.title||x.c.title||'Conversation';
      const body=q?conversationLabels(x.p,x.c)[1]+'\n'+(q.kind==='attention'&&q.question?'Needs you: ':'')+String(q.question||'Needs your answer'):n?.body||(conversationLabels(x.p,x.c)[1]+'\n'+(fallback[x.status]||'New activity'));
      const at=q?Date.parse(q.at)||x.time:Date.parse(held?.ts||'')||x.time;
      return {x,tier,title,body,at};
    });
    if(s.restartNotice)out.push({restart:true,tier:'normal',title:s.restartNotice.notice.title,body:s.restartNotice.notice.body,at:Date.parse(s.restartNotice.ts)||Date.now()});
    return out.sort((a,b)=>({urgent:0,normal:1,quiet:2}[a.tier]??2)-({urgent:0,normal:1,quiet:2}[b.tier]??2)||b.at-a.at);
  }
  function notificationMenu(anchor){
    const entries=notificationEntries(),groups=[['Needs you',e=>e.tier==='urgent'],['Recent',e=>e.tier==='normal'],['Earlier',e=>e.tier!=='urgent'&&e.tier!=='normal']];
    const item=(e,i)=>'<div class="rc-notification-item tier-'+esc(e.tier)+'"><button class="rc-notification-open" data-notification="'+i+'"><strong>'+esc(e.title)+'</strong><span class="rc-notification-body">'+esc(e.body)+'</span><time datetime="'+new Date(e.at).toISOString()+'">'+esc(relativeDate(e.at))+'</time></button><button class="cr-icon rc-notification-read" data-read="'+i+'" aria-label="Mark '+esc(e.title)+' as read" title="Mark as read">'+ic('check')+'</button></div>';
    const d=document.createElement('dialog');d.className='cr-dialog rc-notification-dialog';d.setAttribute('aria-label','Notifications');
    d.innerHTML='<header><h2>Notifications</h2><button class="cr-icon" aria-label="Close notifications">'+ic('x')+'</button></header><div class="rc-notification-list">'+(entries.length?groups.map(([label,f])=>{const rows=entries.map((e,i)=>[e,i]).filter(([e])=>f(e));return rows.length?'<section class="rc-notification-group"><h3>'+label+'</h3>'+rows.map(([e,i])=>item(e,i)).join('')+'</section>':'';}).join(''):'<p>Nothing new. Questions, failures and long turns you started show up here.</p>')+'</div><footer>'+(entries.length?'<button class="cr-secondary" data-read-all>Mark all as read</button>':'')+'<button class="cr-secondary" data-approvals>Message approvals</button><button class="cr-secondary" data-notify-settings>Notification settings</button></footer>';
    d.querySelector('header button').onclick=()=>d.close();d.onclose=()=>{d.remove();anchor?.focus();};
    d.querySelectorAll('[data-notification]').forEach(b=>b.onclick=()=>{const e=entries[Number(b.dataset.notification)];d.close();if(e.restart){engine.clearRestartNotice();refresh();selectProjectScope('');return;}openConversation({dataset:{project:e.x.p.id,session:e.x.c.sessionId}});});
    d.querySelectorAll('[data-read]').forEach(b=>b.onclick=()=>{const e=entries[Number(b.dataset.read)];if(e.restart)engine.clearRestartNotice();else engine.setConversationUnread(e.x.p.id,e.x.c.sessionId,false);b.closest('.rc-notification-item').remove();refresh();});
    d.querySelector('[data-read-all]')?.addEventListener('click',()=>{engine.markAllRead();d.close();refresh();toast('All notifications marked as read.');});
    d.querySelector('[data-approvals]').onclick=()=>{d.close();$('mcpApprovalsBtn').click();};d.querySelector('[data-notify-settings]').onclick=()=>{d.close();settings('notifications');};document.body.append(d);d.showModal();
  }
  function activityMenu(anchor){openMenu(anchor,[{label:'Agent tree',icon:'tree',disabled:!engine.state().sessionId,run:()=>engine.showAgentTree&&engine.showAgentTree()},{label:'Message approvals',icon:'inbox',run:()=>$('mcpApprovalsBtn').click()}]);}
  function conversationMenu(anchor){const s=engine.state(),isChat=s.projects.find(p=>p.id===s.projectId)?.kind==='chat',pinned=isStagePinned(s.projectId,s.sessionId);openMenu(anchor,[
    {heading:'Conversation'},
    {label:pinned?'Unpin conversation':'Pin conversation',icon:'pin',disabled:!s.sessionId,run:()=>{pinStage(s.projectId,s.sessionId,!pinned);toast(!pinned?'Conversation pinned.':'Conversation unpinned.');}},
    {label:'Rename',icon:'edit',disabled:!s.sessionId,run:engine.renameConversation},
    {label:'Suggest a title',icon:'sparkles',disabled:!s.sessionId,run:()=>showTitleSuggestions([{projectId:s.projectId,sessionId:s.sessionId}])},
    {label:'Results',icon:'results',disabled:!s.sessionId,run:()=>showResults()},
    {label:'Terminal view',icon:'console',disabled:!s.sessionId,run:()=>engine.toggleTerminal&&engine.toggleTerminal()},
    {label:'Agent tree',icon:'tree',disabled:!s.sessionId,run:()=>engine.toggleAgentTree&&engine.toggleAgentTree()},
    {label:'Memory',icon:'snippet',run:()=>showMemoryContext()},
    {heading:'Project'},
    ...(window.rcProjectSpaces?.conversationItems?.()||[]),
    {heading:'Run'},
    {label:'Routing & accounts',icon:'route',disabled:!s.sessionId,run:()=>showRouting(s)},
    {label:'Continue with another provider',icon:'switch',disabled:!s.sessionId||isChat,run:()=>showHandoff(s)},
    {label:'Resume a session',icon:'history',disabled:isChat,run:()=>$('resumeBtn').click()},
    {label:'Message delivery',icon:'send',run:engine.showDelivery},
    {label:'Autopilot',icon:'repeat',disabled:!s.sessionId,run:()=>$('autopilotBtn').click()},
    {heading:'More'},
    {label:'Copy conversation ID',icon:'copy',disabled:!s.sessionId,run:()=>navigator.clipboard.writeText(s.sessionId).then(()=>toast('Conversation ID copied.')).catch(()=>toast('Could not copy the conversation ID.'))},
    {label:'Remove from panel',icon:'trash',danger:true,disabled:isChat||!s.sessionId||!!s.running[s.projectId]?.[s.sessionId],run:engine.removeConversation}]);}
  const runningLabel=document.createElement('div');runningLabel.id='runningAccountLabel';runningLabel.hidden=true;const composerStatus=$('composerStatus');if(composerStatus)composerStatus.append(runningLabel);else content.querySelector('.composer').before(runningLabel);
  $('autopilotBtn').insertAdjacentHTML('beforeend','<span>Autopilot</span>');
  new MutationObserver(syncTheme).observe($('themeBtn'),{childList:true,subtree:true});syncTheme();

  function routeKey(s) {
    return [s.projectId, s.sessionId || '', s.model || ''].join('::');
  }
  function routeQuery(s) {
    return (
      'projectId=' +
      encodeURIComponent(s.projectId) +
      (s.sessionId ? '&sessionId=' + encodeURIComponent(s.sessionId) : '') +
      (s.model ? '&model=' + encodeURIComponent(s.model) : '')
    );
  }
  async function loadRoutePreview(s = engine.state(), force = false) {
    if (!s.projectId) return;
    const key = routeKey(s);
    if (routePending.has(key)) return routePending.get(key);
    if (!force && Date.now() - (routeFetched.get(key) || 0) < 5000) return routeCache.get(key);
    routeFetched.set(key, Date.now());
    const work = workspaceRequest('routing/preview?' + routeQuery(s))
      .then((data) => {
        routeCache.set(key, data);
        if (routeKey(engine.state()) === key) renderSendAccounts();
        return data;
      })
      .catch(() => undefined)
      .finally(() => routePending.delete(key));
    routePending.set(key, work);
    return work;
  }
  function routeAccount(name) {
    return accountName(engine.state().accounts.find((a) => a.name === name));
  }
  function routingCards(data) {
    return `<div class="route-decision"><small>Next turn · ${esc(data.strategy)}</small><strong>${data.selected ? esc(routeAccount(data.selected)) : 'Waiting for an eligible account'}</strong><p>${esc(data.reason)}. Selection is checked again when work starts.</p>${data.runningAccount ? `<p>Current turn: ${esc(routeAccount(data.runningAccount))}</p>` : ''}</div><div class="route-candidates">${data.candidates.map((c) => `<article><div><strong>${esc(routeAccount(c.name))}</strong><span class="route-badge ${c.eligible ? 'eligible' : ''}">${c.name === data.selected ? 'Selected' : c.eligible ? 'Fallback' : 'Excluded'}</span></div><p>${c.eligible ? 'Eligible for this turn' : esc(c.reasons.join(' · '))}</p><small>${c.load} active${c.maxConcurrent ? ' / ' + c.maxConcurrent + ' slots' : ''} · ${c.usedPercent === undefined ? 'Quota unknown' : Math.round(c.usedPercent) + '% used'}${c.reservePercent ? ' · ' + c.reservePercent + '% reserved' : ''}${c.quotaAt ? ' · Read ' + esc(new Date(c.quotaAt).toLocaleTimeString()) : ''}</small></article>`).join('')}</div>`;
  }
  async function showRouting(target = engine.state()) {
    const d = workspaceDialog(
      'Routing & accounts',
      `<nav class="route-tabs" aria-label="Routing views"><button class="active" data-tab="preview">Preview & controls</button><button data-tab="history">History</button></nav><div data-route-body>Loading…</div>`,
    );
    let tab = 'preview';
    async function render() {
      try {
        const el = d.querySelector('[data-route-body]');
        if (tab === 'history') {
          const data = await workspaceRequest('routing/history?' + routeQuery(target));
          if (!d.open || tab !== 'history') return;
          el.innerHTML = `${data.handoffs.map((h) => `<button class="cr-secondary route-link" data-handoff="${esc(h.sourceSessionId === target.sessionId ? h.targetSessionId : h.sourceSessionId)}">${h.sourceSessionId === target.sessionId ? 'Open continuation' : 'Open source conversation'} · ${providerName(h.targetProvider)}</button>`).join('')}<div class="route-history">${data.events.map((h) => `<article><time>${esc(new Date(h.at).toLocaleString())}</time><strong>${esc(h.kind.replaceAll('_', ' '))}</strong><p>${h.account ? esc(routeAccount(h.account)) + ' · ' : ''}${esc(h.model || h.provider || '')}</p>${h.kind === 'routing_preference' ? `<p>Next turn: ${h.detail.nextAccount ? esc(routeAccount(h.detail.nextAccount)) : 'Automatic'} · Lock: ${h.detail.lockedAccount ? esc(routeAccount(h.detail.lockedAccount)) : 'None'}${h.detail.useReserve ? ' · Priority work' : ''}</p>` : ''}${h.detail.reason ? `<small>${esc(h.detail.reason)}</small>` : ''}${h.detail.candidates ? `<details><summary>Decision details</summary>${routingCards(h.detail)}</details>` : ''}</article>`).join('') || '<p class="cr-empty">Routing history appears when a new turn starts.</p>'}</div>`;
          el.querySelectorAll('[data-handoff]').forEach(
            (b) =>
              (b.onclick = async () => {
                await engine.reloadProjects();
                await engine.select(target.projectId, b.dataset.handoff);
                d.close();
                open();
              }),
          );
          return;
        }
        const data = await workspaceRequest('routing/preview?' + routeQuery(target));
        if (!d.open || tab !== 'preview') return;
        routeCache.set(routeKey(target), data);
        const pool = engine.state().accounts.filter((a) => a.provider === data.provider),
          options = (selected) =>
            '<option value="">Automatic routing</option>' +
            pool
              .map(
                (a) =>
                  `<option value="${esc(a.name)}" ${a.name === selected ? 'selected' : ''}>${esc(accountName(a))}</option>`,
              )
              .join('');
        el.innerHTML = `${routingCards(data)}<form class="workspace-form route-controls"><label>Account for the next turn<select name="next">${options(data.preferences.nextAccount)}</select></label><label>Account lock<select name="lock">${options(data.preferences.lockedAccount)}</select></label><p class="cr-note">A lock stays with this conversation. Work waits if that account is unavailable. Changing a lock leaves the current attempt running.</p><label class="workspace-check"><input type="checkbox" name="reserve" ${data.preferences.useReserve ? 'checked' : ''}>Priority work: allow this conversation to use reserved quota</label><p class="cr-note">Provider limits and concurrent-task limits still apply.</p><p role="alert"></p><footer><button type="button" class="cr-secondary" data-switch ${!data.runningAccount ? 'disabled' : ''}>Switch now</button><button class="cr-primary">Save for next turn</button></footer><small>Switch now interrupts at a resumable boundary. Background work may stop when the account changes.</small></form>`;
        const f = el.querySelector('form');
        async function save(switchNow) {
          const buttons = f.querySelectorAll('button');
          buttons.forEach((b) => (b.disabled = true));
          try {
            const next = f.elements.next.value,
              lock = f.elements.lock.value;
            if (next && lock && next !== lock)
              throw new Error('Choose the locked account, or clear the lock.');
            if (switchNow && !next && !lock) throw new Error('Choose an account to switch to.');
            await workspaceRequest('routing/conversation', {
              projectId: target.projectId,
              sessionId: target.sessionId,
              nextAccount: next || null,
              lockedAccount: lock || null,
              useReserve: f.elements.reserve.checked,
            });
            if (switchNow)
              await workspaceRequest('switch', {
                projectId: target.projectId,
                sessionId: target.sessionId,
                account: next || lock,
              });
            routeCache.delete(routeKey(target));
            toast(switchNow ? 'Switch requested.' : 'Conversation routing saved.');
            await render();
            await loadRoutePreview(engine.state(), true);
          } catch (e) {
            f.querySelector('[role=alert]').textContent = e.message;
            buttons.forEach((b) => (b.disabled = false));
          }
        }
        f.onsubmit = (e) => {
          e.preventDefault();
          save(false);
        };
        f.querySelector('[data-switch]').onclick = () => save(true);
      } catch (e) {
        if (d.open) d.querySelector('[data-route-body]').textContent = e.message;
      }
    }
    d.querySelectorAll('[data-tab]').forEach(
      (b) =>
        (b.onclick = () => {
          tab = b.dataset.tab;
          d.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('active', x === b));
          render();
        }),
    );
    render();
  }
  async function showHealth() {
    const d = workspaceDialog(
      'Account health & capacity',
      `<p class="cr-note">Checks local credentials, quota freshness, and cached model compatibility. No test prompt is sent.</p><div class="workspace-actions"><button class="cr-secondary" data-refresh>Refresh checks</button></div><div data-health>Loading…</div>`,
    );
    async function load() {
      try {
        const model = engine.state().model,
          rows = await workspaceRequest(
            'accounts/health' + (model ? '?model=' + encodeURIComponent(model) : ''),
          );
        if (!d.open) return;
        d.querySelector('[data-health]').innerHTML =
          `${model ? `<p class="cr-note">Requested model: ${esc(model)}</p>` : ''}<div class="health-grid">${rows.map((a) => `<form class="workspace-form health-card" data-account="${esc(a.name)}"><h3>${esc(a.displayName)}</h3><small>${providerName(a.provider)} · ${a.paused ? 'Paused' : a.load + ' active tasks'}</small><dl><dt>Authentication</dt><dd>${esc(a.credentials)}</dd><dt>Model</dt><dd>${esc(a.compatibility)}</dd><dt>Usage reading</dt><dd>${a.quotaAt ? esc(new Date(a.quotaAt).toLocaleString()) + (a.quotaStale ? ' · Stale' : ' · Recent') : 'Unavailable'}${a.quotaRetryAt ? '<br>Next retry ' + esc(new Date(a.quotaRetryAt).toLocaleTimeString()) : ''}</dd></dl><div class="capacity-fields"><label>Concurrent tasks<input name="capacity" type="number" min="0" max="100" step="1" value="${a.maxConcurrent}"><small>0 means unlimited</small></label><label>Reserve quota (%)<input name="reserve" type="number" min="0" max="95" value="${a.reservePercent}"><small>Held for priority work</small></label></div><p role="alert"></p><footer><button class="cr-secondary">Save limits</button></footer></form>`).join('')}</div><p class="cr-note">Reserves use the tightest applicable reported quota window. Unknown usage cannot enforce a reserve. Active and background tasks count toward capacity; new limits apply to future attempts.</p>`;
        d.querySelectorAll('form').forEach(
          (f) =>
            (f.onsubmit = async (e) => {
              e.preventDefault();
              const b = f.querySelector('button');
              b.disabled = true;
              try {
                await workspaceRequest('accounts/capacity', {
                  name: f.dataset.account,
                  maxConcurrent: Number(f.elements.capacity.value),
                  reservePercent: Number(f.elements.reserve.value),
                });
                f.querySelector('[role=alert]').classList.add('saved');
                f.querySelector('[role=alert]').textContent = 'Limits saved.';
                routeCache.clear();
                await engine.pollAccounts();
              } catch (e) {
                f.querySelector('[role=alert]').textContent = e.message;
              } finally {
                b.disabled = false;
              }
            }),
        );
      } catch (e) {
        d.querySelector('[data-health]').textContent = e.message;
      }
    }
    d.querySelector('[data-refresh]').onclick = load;
    load();
  }
  async function showHandoff(target = engine.state()) {
    const d = workspaceDialog(
      'Continue with another provider',
      `<div data-handoff-body>Preparing context…</div>`,
    );
    d.classList.add('handoff-dialog');
    try {
      const data = await workspaceRequest('routing/handoff?' + routeQuery(target));
      if (!d.open) return;
      d.querySelector('[data-handoff-body]').innerHTML =
        `<form class="workspace-form"><p class="cr-note">Start a linked conversation in the same project. Review the source excerpts below and add missing decisions or next steps.</p><fieldset class="route-provider"><legend>Continue with</legend>${data.providers.map((p, i) => `<label><input type="radio" name="provider" value="${p}" ${!i ? 'checked' : ''}>${providerName(p)}</label>`).join('') || '<p>Connect an account for another provider first.</p>'}</fieldset><label>Context to carry over<textarea name="context" rows="11" maxlength="50000" required>${esc(data.context)}</textarea></label><fieldset class="memory-share" data-handoff-memory><legend>Shared memory to carry over</legend><div data-handoff-choices></div></fieldset><label>Next instruction<textarea name="instruction" rows="3" maxlength="10000" required placeholder="What should the next provider do?"></textarea></label><p class="cr-note">Finish or stop the source conversation, stop autopilot, and remove pending messages before starting.</p><p role="alert"></p><footer><button class="cr-primary" ${data.providers.length ? '' : 'disabled'}>Start continuation</button></footer></form>`;
      const f = d.querySelector('form'),
        storageKey = 'x056_handoff_' + target.projectId + '_' + target.sessionId;
      function memoryChoices(){const entries=data.memories?.[f.elements.provider.value]||[];f.querySelector('[data-handoff-choices]').innerHTML=entries.map(m=>`<label class="workspace-check"><input type="checkbox" name="handoffMemory" value="${esc(m.id)}" checked><span>${esc(m.title)} <small>v${m.revision}</small></span></label>`).join('')||'<p class="cr-note">No matching shared knowledge for this provider.</p>';}
      f.querySelectorAll('[name=provider]').forEach(x=>x.onchange=memoryChoices);memoryChoices();
      let ticket = null;
      try {
        ticket = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
      } catch {}
      if (ticket) {
        f.querySelector('[data-handoff-memory]').hidden=true;
        f.elements.context.value = ticket.input.context;
        f.elements.instruction.value = ticket.input.instruction;
        f.elements.provider.value = ticket.input.provider;
        f.querySelectorAll('input,textarea').forEach((x) => (x.disabled = true));
        f.querySelector('button').textContent = 'Check continuation';
      }
      f.onsubmit = async (e) => {
        e.preventDefault();
        const b = f.querySelector('button');
        b.disabled = true;
        try {
          const included=(data.memories?.[f.elements.provider.value]||[]).filter(m=>[...f.querySelectorAll('[name=handoffMemory]:checked')].some(x=>x.value===m.id));
          const input = ticket?.input || {
            projectId: target.projectId,
            sessionId: target.sessionId,
            provider: f.elements.provider.value,
            context: f.elements.context.value+(included.length?'\n\nOperator-selected shared knowledge:\n'+included.map(m=>'['+m.id+' rev '+m.revision+'] '+m.title+'\n'+m.content).join('\n\n'):''),
            instruction: f.elements.instruction.value,
          };
          if (!ticket || JSON.stringify(ticket.input) !== JSON.stringify(input))
            ticket = { input, requestId: crypto.randomUUID() };
          sessionStorage.setItem(storageKey, JSON.stringify(ticket));
          f.querySelectorAll('input,textarea').forEach((x) => (x.disabled = true));
          const result = await workspaceRequest('routing/handoff', { ...input, requestId: ticket.requestId });
          if (result.status !== 'accepted' || !result.sessionId)
            throw new Error(
              'Delivery is uncertain. Keep this dialog open and retry to check the same request.',
            );
          sessionStorage.removeItem(storageKey);
          await engine.reloadProjects();
          await engine.select(target.projectId, result.sessionId);
          d.close();
          open();
        } catch (e) {
          f.querySelector('[role=alert]').textContent = e.message;
          b.disabled = false;
          b.textContent = 'Check continuation';
          try {
            const status = await workspaceRequest('messages/status?requestId=' + ticket.requestId);
            if (['failed', 'not_received'].includes(status.status)) {
              sessionStorage.removeItem(storageKey);
              ticket = null;
              f.querySelector('[data-handoff-memory]').hidden=false;
              f.querySelectorAll('input,textarea').forEach((x) => (x.disabled = false));
              b.textContent = 'Start continuation';
            }
          } catch {}
        }
      };
    } catch (e) {
      if (d.open) d.querySelector('[data-handoff-body]').textContent = e.message;
    }
  }

  const releaseLoaded = window.X056_RELEASE || null;
  let releaseCurrent = null,
    releaseError = '';
  $('crConnection').insertAdjacentHTML(
    'beforebegin',
    '<button id="currentVersion" aria-label="Current version">Version…</button>',
  );
  function releaseChanged() {
    return !!(
      releaseLoaded &&
      releaseCurrent &&
      (releaseLoaded.backend.revision !== releaseCurrent.backend.revision ||
        releaseLoaded.backend.source !== releaseCurrent.backend.source ||
        releaseLoaded.ui.fingerprint !== releaseCurrent.ui.fingerprint)
    );
  }
  async function checkRelease() {
    try {
      const response = await fetch('/api/version', { cache: 'no-store' });
      if (!response.ok) throw new Error('Version information is unavailable');
      releaseCurrent = await response.json();
      releaseError = '';
    } catch (e) {
      releaseError = e.message;
    }
    const b = $('currentVersion');
    b.dataset.stale = String(releaseChanged());
    b.textContent = releaseChanged()
      ? 'Update available'
      : releaseLoaded
        ? 'v' + releaseLoaded.backend.revision
        : 'Version unavailable';
    b.title = releaseChanged()
      ? 'The server has a newer release. Click for details.'
      : releaseError || 'Current version';
  }
  $('currentVersion').onclick = async () => {
    await checkRelease();
    const server = releaseCurrent,
      loaded = releaseLoaded && { ...releaseLoaded,
        ui: server?.ui.fingerprint === releaseLoaded.ui.fingerprint ? server.ui : releaseLoaded.ui },
      d = workspaceDialog(
        'Current version',
        `<p class="release-state">${releaseChanged() ? 'A newer release is running. Refresh this page to load it.' : releaseError ? esc(releaseError) : loaded ? 'This page matches the running release.' : 'This page has no build stamp. Refresh after deployment to verify the loaded version.'}</p>${loaded ? `<dl class="release-info"><dt>Backend</dt><dd>${esc(loaded.backend.revision)}</dd><dt>Interface</dt><dd>${esc(loaded.ui.revision)}${loaded.ui.dirty ? ' · staged changes' : ''}<br><small>${esc(loaded.ui.fingerprint.slice(0, 12))}</small></dd><dt>Built</dt><dd>${loaded.backend.builtAt ? esc(new Date(loaded.backend.builtAt).toLocaleString()) : 'Development build'}</dd><dt>Server started</dt><dd>${esc(new Date(loaded.backend.startedAt).toLocaleString())}</dd></dl>` : ''}${releaseChanged() ? `<p class="cr-note">Running backend ${esc(server.backend.revision)} · interface ${esc(server.ui.revision)}</p>` : ''}<div class="workspace-actions"><button class="cr-primary" data-refresh-page>Refresh page</button><button class="cr-secondary" data-check-release>Check again</button></div>`,
      );
    d.classList.add('workspace-form-dialog');
    d.querySelector('[data-refresh-page]').onclick = () => location.reload();
    d.querySelector('[data-check-release]').onclick = () => {
      d.close();
      $('currentVersion').click();
    };
  };
  checkRelease();
  setInterval(() => {
    if (!document.hidden) checkRelease();
  }, 60000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkRelease();
  });

  // Shared memory workspace. Sources and proposals remain distinct from confirmed knowledge.
  const memoryKinds = ['fact', 'decision', 'preference'];
  let memoryTab = 'knowledge',
    memoryOffset = 0,
    memoryRows = [],
    memorySelection = new Map(),
    memoryRequest = 0,
    memoryTimer,
    memoryNoSources = '';
  workspace.insertAdjacentHTML(
    'beforeend',
    `<div id="crMemory" class="cr-page" hidden><div class="cr-heading"><div><div class="cr-eyebrow">SHARED KNOWLEDGE</div><h1>Memory</h1><p>Decisions and context that travel with your work.</p></div><div class="workspace-actions"><button id="memoryMore" class="cr-icon" aria-label="Memory tools">${ic('more')}</button><button id="memoryImport" class="cr-secondary">Import memories</button><button id="memoryNew" class="cr-primary">${ic('plus')} New memory</button></div></div><div id="memoryStats" class="memory-stats"></div><div class="cr-tabs memory-tabs" role="group" aria-label="Memory view"><button data-memory-tab="knowledge" class="selected">Memory</button><button data-memory-tab="inbox">Inbox <span id="memoryInboxCount"></span></button><button data-memory-tab="sources">Sources</button></div><div class="memory-filters"><label class="cr-search">${ic('search')}<input id="memorySearch" type="search" placeholder="Search knowledge and decisions" aria-label="Search memory"></label><select id="memoryProject" aria-label="Memory project"></select><select id="memoryKind" aria-label="Memory type"><option value="">All types</option>${memoryKinds.map((k) => `<option>${k}</option>`).join('')}</select><select id="memoryProvider" aria-label="Memory provider"><option value="">Both providers</option><option value="codex">ChatGPT / Codex</option><option value="claude">Claude</option></select><button id="memorySharedChip" class="cr-secondary memory-chip" aria-pressed="false">${ic('share')}<span>Shared with us</span></button><button id="memoryFilters" class="cr-secondary">Filters</button></div><div id="memoryExtra" class="memory-filters" hidden><select id="memoryConversation" aria-label="Memory conversation"><option value="">All conversations</option></select><select id="memoryStatus" aria-label="Memory status"><option value="confirmed">Confirmed</option><option value="archived">Archived</option><option value="deleted">Trash</option><option value="superseded">Superseded</option></select><select id="memoryScope" aria-label="Memory sharing scope"><option value="">All scopes</option><option value="conversation">Conversation</option><option value="project">Work / Chat</option><option value="space">Primary Project</option><option value="shared">Shared projects</option><option value="global">Workspace</option></select><input id="memoryTag" type="search" placeholder="Filter by tag" aria-label="Memory tag"><label class="workspace-check"><input type="checkbox" id="memoryExcluded">Excluded sources</label></div><div id="memoryBulk" class="workspace-bulk" hidden><strong></strong><button data-memory-bulk="confirmed">Confirm</button><button data-memory-bulk="archived">Archive</button><button data-memory-bulk="deleted">Move to trash</button><button data-memory-merge>Merge</button><button data-memory-clear>Clear</button></div><p id="memoryNotice" class="cr-note"></p><div id="memoryFileActions" class="workspace-actions" hidden><button id="memoryUploadFiles" class="cr-secondary">Upload files</button><button id="memoryChooseFiles" class="cr-secondary">Choose from Files</button></div><div id="memoryDocumentJobs"></div><div id="memoryItems" aria-live="polite"></div><div id="memoryPages" class="memory-pagination"></div></div>`,
  );
  primaryNav.insertAdjacentHTML(
    'beforeend',
    `<button id="crMemoryTab">${ic('snippet')}<span>Memory</span></button>`,
  );
  const memorySpaces=()=>window.rcProjectSpaces?.enabled()?window.rcProjectSpaces.list():[];
  const memoryOwner=(id)=>id?.startsWith('space_')?{spaceId:id}:{projectId:id};
  const memoryProjectName = (id) => memorySpaces().find(p=>p.id===id)?.name||engine.state().projects.find((p) => p.id === id)?.name || 'Workspace';
  /** The Project a memory came from, when the list shows it only because it was
   *  shared with the Project on screen; '' for its own. */
  function memorySharedFrom(e) {
    const here = $('memoryProject').value,
      owner = e.spaceId || e.projectId;
    if (!here || !owner || owner === here || e.scope === 'global') return '';
    const holds = (s, pid, sid) => (s.members || []).some((m) => m.projectId === pid && (!sid || m.sessionId === sid)) || (s.workProjects || []).some((w) => w.id === pid && w.wholeProject);
    // A Work project or Chat reads its own Project's memories; nothing was shared.
    if (e.spaceId && !here.startsWith('space_') && memorySpaces().some((s) => s.id === e.spaceId && holds(s, here))) return '';
    const from = e.spaceId ? null : memorySpaces().find((s) => holds(s, e.projectId, e.sessionId)) || memorySpaces().find((s) => holds(s, e.projectId));
    return from && from.id !== here ? from.name : memoryProjectName(owner);
  }
  const memoryOrigin = (e) => {
    const from = memorySharedFrom(e), name = memoryProjectName(e.spaceId || e.projectId);
    return from ? `<span class="memory-shared-from">Shared from ${esc(from)}</span>${from === name ? '' : ' · ' + esc(name)}` : esc(name);
  };
  const memoryDate = (value) => (value ? new Date(value).toLocaleString() : '');
  const memoryRequestApi = (path, body) => workspaceRequest('memory/' + path, body);
  function memoryOptions(selected = '', all = true) {
    return (
      (all ? '<option value="">All projects</option>' : '') +
      memorySpaces().map(p=>`<option value="${esc(p.id)}" ${p.id===selected?'selected':''}>Project · ${esc(p.name)}</option>`).join('')+
      engine
        .state()
        .projects.map(
          (p) =>
            `<option value="${esc(p.id)}" ${p.id === selected ? 'selected' : ''}>${esc(p.name)}</option>`,
        )
        .join('')
    );
  }
  function memoryConversations() {
    const selected = $('memoryConversation').value,
      pid = $('memoryProject').value;
    $('memoryConversation').innerHTML =
      '<option value="">All conversations</option>' +
      cards()
        .filter((c) => !pid || c.p.id === pid)
        .map(
          (c) =>
            `<option value="${esc(c.c.sessionId)}" ${c.c.sessionId === selected ? 'selected' : ''}>${esc(conversationLabelText(c.p,c.c))}</option>`,
        )
        .join('');
  }
  function memoryQuery() {
    const q = {
      query: $('memorySearch').value,
      ...memoryOwner($('memoryProject').value),
      sessionId: $('memoryConversation').value,
      provider: $('memoryProvider').value,
      kind: $('memoryKind').value,
      status: memoryTab === 'inbox' ? 'proposed' : $('memoryStatus').value,
      scope: $('memoryScope').value,
      tag: $('memoryTag').value,
      limit: 40,
      offset: memoryOffset,
    };
    return new URLSearchParams(Object.entries(q).filter(([, v]) => v !== ''));
  }
  async function loadMemory() {
    if ($('crMemory').classList.contains('state-mode')) return;
    const serial = ++memoryRequest;
    document.querySelectorAll('[data-memory-tab]').forEach(b=>b.classList.toggle('selected',b.dataset.memoryTab===memoryTab||(memoryTab==='shared'&&b.dataset.memoryTab==='knowledge')));
    $('memorySharedChip').setAttribute('aria-pressed',String(memoryTab==='shared'));$('memorySharedChip').hidden=!['knowledge','shared'].includes(memoryTab);
    $('memoryFileActions').hidden=memoryTab!=='sources'||!window.rcProjectSpaces?.enabled();
    $('memoryDocumentJobs').innerHTML='';
    $('memoryStatus').hidden=memoryTab!=='knowledge';
    $('memoryExcluded').parentElement.hidden=memoryTab!=='sources';
    $('memoryScope').hidden=$('memoryTag').hidden=memoryTab==='sources'||memoryTab==='activity';
    const activeFilters=[$('memoryConversation').value,memoryTab==='knowledge'&&$('memoryStatus').value!=='confirmed',$('memoryScope').hidden?'':$('memoryScope').value,$('memoryTag').hidden?'':$('memoryTag').value,memoryTab==='sources'&&$('memoryExcluded').checked].filter(Boolean).length;
    $('memoryFilters').textContent='Filters'+(activeFilters?' · '+activeFilters:'');
    memorySelection.clear();
    renderMemoryBulk();
    try {
      const q = memoryQuery(),
        [stats, data] = await Promise.all([
          memoryRequestApi('stats?'+new URLSearchParams(memoryOwner($('memoryProject').value))),
          memoryRequestApi(
            memoryTab === 'shared'?'shared?'+q:memoryTab === 'activity'
              ? 'activity?' + q
              : memoryTab === 'sources'
                ? 'sources?' + q + '&excluded=' + $('memoryExcluded').checked + (window.rcProjectSpaces?.enabled()?'&omitFileDocuments=true':'')
                : 'search?' + q,
          ),
        ]);
      if (serial !== memoryRequest) return;
      if(memoryTab==='sources'&&window.rcProjectSpaces?.enabled())loadMemoryDocuments(serial);
      memoryNoSources = stats.indexing ? 'Sources are still being counted. They show up here in a few minutes.' : 'No sources in this view';
      const counts = Object.fromEntries(stats.entries.map((x) => [x.status, Number(x.count)]));
      $('memoryInboxCount').textContent = counts.proposed || '';
      $('memoryStats').innerHTML =
        `<span><strong>${counts.confirmed || 0}</strong> confirmed</span><span><strong>${counts.proposed || 0}</strong> to review</span><span>${stats.indexing?'Counting sources…':`<strong>${stats.sources}</strong> ${stats.sources===1?'source':'sources'}`}</span><span class="memory-enabled">${stats.settings.enabled ? 'Memory on' : 'Memory off'} · ${stats.settings.maxTokens.toLocaleString()} token budget</span>`;
      $('memoryNotice').textContent =
        memoryTab === 'inbox'
          ? 'Review proposals before they can be included in new turns.'
          : memoryTab === 'sources'
            ? 'Original excerpts and documents. Open a source to create a memory or exclude it.'
            : memoryTab === 'activity'
              ? 'The exact memory revisions included when each turn started.'
              : 'Confirmed memories are retrieved within their sharing scope. Archived and trashed entries are excluded.';
      memoryRows = Array.isArray(data) ? data : data.items||data.entries||[];
      $('memoryItems').innerHTML =
        memoryTab === 'activity'
          ? memoryActivity(memoryRows)
          : memoryTab === 'sources'
            ? (memoryRows.length?memorySourceRows(memoryRows):(window.rcProjectSpaces?.enabled()?'':memoryEmpty(memoryNoSources)))
            : memoryEntryRows(memoryRows);
      if(memoryTab==='shared')$('memoryItems').innerHTML=(data.entries?.length?memoryEntryRows(data.entries):'')+(data.sources?.length?memorySourceRows(data.sources):'')||memoryEmpty('No shared memory in this view');
      const total = data.total || memoryRows.length;
      $('memoryPages').hidden=memoryTab==='sources'&&!total;
      $('memoryPages').innerHTML =
        memoryTab === 'activity'
          ? ''
          : `<span>${total ? memoryOffset + 1 : 0}–${Math.min(memoryOffset + 40, total)} of ${total}${data.truncated ? '+' : ''}</span><button class="cr-secondary" data-memory-prev ${memoryOffset === 0 ? 'disabled' : ''}>Previous</button><button class="cr-secondary" data-memory-next ${memoryOffset + 40 >= total ? 'disabled' : ''}>Next</button>`;
      $('memoryPages')
        .querySelector('[data-memory-prev]')
        ?.addEventListener('click', () => {
          memoryOffset = Math.max(0, memoryOffset - 40);
          loadMemory();
        });
      $('memoryPages')
        .querySelector('[data-memory-next]')
        ?.addEventListener('click', () => {
          memoryOffset += 40;
          loadMemory();
        });
    } catch (e) {
      if (serial === memoryRequest)
        $('memoryItems').innerHTML =
          `<div class="cr-empty" role="alert">${esc(e.message)} <button class="cr-text-button" id="memoryRetry">Retry</button></div>`;
      $('memoryRetry')?.addEventListener('click', loadMemory);
    }
  }
  function memoryEmpty(text) {
    return `<div class="memory-empty">${ic('snippet')}<h3>${esc(text)}</h3><p>Add a memory or import source material to start building shared knowledge.</p></div>`;
  }
  function memoryEntryRows(rows) {
    return (
      rows
        .map(
          (e) =>
            `<article class="memory-row"><input type="checkbox" data-memory-select="${esc(e.id)}" aria-label="Select ${esc(e.title)}"><button class="memory-row-main" data-memory-open="${esc(e.id)}"><span class="memory-row-top"><strong>${esc(e.title)}</strong>${e.pinned ? ic('pin') : ''}<span class="memory-kind">${esc(e.kind)}</span></span><span class="memory-excerpt">${esc(e.summary || e.content.slice(0, 200))}</span><span class="memory-meta">${memoryOrigin(e)} · ${esc(e.scope === 'global' ? 'Workspace' : e.scope)} · ${esc(e.providers.map(providerName).join(' + '))} · v${e.revision}${e.tags.length ? ' · ' + esc(e.tags.map((t) => '#' + t).join(' ')) : ''}</span>${e.staleReason || e.expired ? `<span class="memory-warning">${esc(e.staleReason || 'Expired')}</span>` : ''}</button><span class="memory-row-end"><time title="${esc(memoryDate(e.updatedAt))}">${esc(relativeDate(new Date(e.updatedAt).toISOString()))}</time>${e.status === 'proposed' ? `<button class="cr-secondary" data-memory-confirm="${esc(e.id)}">Review</button>` : ''}</span></article>`,
        )
        .join('') ||
      memoryEmpty(memoryTab === 'inbox' ? 'Nothing waiting for review' : 'No memories in this view')
    );
  }
  function memorySourceRows(rows) {
    return (
      rows
        .map(
          (s) =>
            `<article class="memory-row"><span class="memory-source-icon">${ic(s.kind === 'conversation' ? 'chat' : 'file')}</span><button class="memory-row-main" data-memory-source="${esc(s.id)}"><span class="memory-row-top"><strong>${esc(s.title)}</strong><span class="memory-kind">${esc(s.kind)}</span></span><span class="memory-excerpt">${esc(s.content.slice(0, 180))}</span><span class="memory-meta">${esc(memoryProjectName(s.spaceId||s.projectId))} · ${esc(memoryDate(s.at))}${s.excluded ? ' · Excluded' : ''}</span></button></article>`,
        )
        .join('') || memoryEmpty(memoryNoSources)
    );
  }
  function memoryPassageRows(passages=[]) {
    return passages.map(p=>`<button class="memory-context-row" data-cited-source="${esc(p.sourceId)}" data-version="${esc(p.versionId)}" data-passage="${esc(p.id)}"><span>${esc(p.title)}<small>${esc(memoryLocator(p.citation.locator))}</small></span><small>Source passage</small></button>`).join('');
  }
  function bindMemoryCitations(host){host.querySelectorAll('[data-cited-source]').forEach(b=>b.onclick=()=>showMemorySourceRevision(b.dataset.citedSource,b.dataset.version,b.dataset.passage));}
  function memoryActivity(rows) {
    return (
      rows
        .map(
          (r) =>
            `<details class="memory-activity"><summary><span>${ic('history')}<strong>${esc(cards().find((c) => c.c.sessionId === r.sessionId)?.c.title || 'Conversation')}</strong><small>${esc(providerName(r.provider))} · ${esc(memoryProjectName(r.projectId))}</small></span><span>${r.items.length} notes · ${(r.passages||[]).length} passages · ~${r.estimatedTokens} tokens<small>${esc(memoryDate(r.at))}</small></span></summary><div class="memory-activity-body">${r.enabled ? '' : '<p>Memory was disabled for this turn.</p>'}${r.items.map((i) => `<button class="memory-context-row" data-memory-open="${esc(i.id)}"><span>${esc(i.title)} <small>v${i.revision}</small></span><small>${esc(i.reason)}</small></button>`).join('')}${memoryPassageRows(r.passages)}${!r.items.length&&!r.passages?.length?'<p>No memory was included.</p>':''}${r.skipped.length ? `<small>${r.skipped.length} excluded or beyond the context budget.</small>` : ''}</div></details>`,
        )
        .join('') || memoryEmpty('No context history yet')
    );
  }
  function renderMemoryBulk() {
    const bar = $('memoryBulk');
    bar.hidden = !memorySelection.size;
    bar.querySelector('strong').textContent = memorySelection.size + ' selected';
    bar.querySelector('[data-memory-merge]').disabled = memorySelection.size < 2 || memorySelection.size > 21;
  }
  $('memoryItems').onclick = (e) => {
    const b = e.target.closest('[data-memory-open],[data-memory-confirm],[data-memory-source],[data-cited-source]');
    if (b) {
      if(b.dataset.citedSource)showMemorySourceRevision(b.dataset.citedSource,b.dataset.version,b.dataset.passage);
      else if (b.dataset.memorySource) showMemorySource(b.dataset.memorySource);
      else showMemoryEntry(b.dataset.memoryOpen || b.dataset.memoryConfirm);
    }
  };
  $('memoryItems').onchange = (e) => {
    const id = e.target.dataset.memorySelect;
    if (id) {
      if (e.target.checked)
        memorySelection.set(
          id,
          memoryRows.find((x) => x.id === id),
        );
      else memorySelection.delete(id);
      renderMemoryBulk();
    }
  };
  $('memoryBulk').onclick = async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.hasAttribute('data-memory-clear')) {
      $('memoryItems')
        .querySelectorAll('input:checked')
        .forEach((x) => (x.checked = false));
      memorySelection.clear();
      renderMemoryBulk();
      return;
    }
    if (b.hasAttribute('data-memory-merge')) {
      mergeMemories([...memorySelection.values()]);
      return;
    }
    if (!b.dataset.memoryBulk) return;
    b.disabled = true;
    try {
      await memoryRequestApi('bulk', {
        items: [...memorySelection.values()].map(({ id, revision }) => ({ id, revision })),
        status: b.dataset.memoryBulk,
      });
      loadMemory();
    } catch (err) {
      toast(err.message);
    } finally {
      b.disabled = false;
    }
  };
  document.querySelectorAll('[data-memory-tab]').forEach(
    (b) =>
      (b.onclick = () => {
        memoryTab = b.dataset.memoryTab;
        memoryOffset = 0;
        document
          .querySelectorAll('[data-memory-tab]')
          .forEach((x) => x.classList.toggle('selected', x === b));
        $('memoryKind').hidden = memoryTab === 'sources' || memoryTab === 'activity';
        $('memoryStatus').disabled = memoryTab !== 'knowledge';
        $('memoryProvider').hidden = memoryTab === 'sources' || memoryTab === 'activity';
        $('memorySearch').disabled = memoryTab === 'activity';
        loadMemory();
      }),
  );
  for (const id of ['memorySearch', 'memoryTag'])
    $(id).oninput = () => {
      clearTimeout(memoryTimer);
      memoryTimer = setTimeout(() => {
        memoryOffset = 0;
        loadMemory();
      }, 220);
    };
  for (const id of [
    'memoryProject',
    'memoryKind',
    'memoryProvider',
    'memoryStatus',
    'memoryScope',
    'memoryConversation',
    'memoryExcluded',
  ])
    $(id).onchange = () => {
      memoryOffset = 0;
      if (id === 'memoryProject') memoryConversations();
      loadMemory();
    };
  $('memoryFilters').onclick = () => {
    $('memoryExtra').hidden = !$('memoryExtra').hidden;
    $('crMemory').classList.toggle('memory-filters-open',!$('memoryExtra').hidden);
  };
  $('memoryUploadFiles').onclick=()=>memoryFilePicker(true);
  $('memoryChooseFiles').onclick=()=>memoryFilePicker(false);
  $('memorySharedChip').onclick=()=>{memoryTab=memoryTab==='shared'?'knowledge':'shared';memoryOffset=0;loadMemory();};
  $('memoryNew').onclick = () => editMemory();
  $('memoryImport').onclick = () => importMemorySources();
  $('crMemoryTab').onclick = () => showSection('memory');
  $('memoryMore').onclick = (e) =>
    openMenu(e.currentTarget, [
      { label: 'Memory settings', icon: 'gear', run: ()=>settings('memory') },
      { label: 'Context history', icon: 'history', run: ()=>{memoryTab='activity';memoryOffset=0;loadMemory();} },
      { label: 'Import memories', icon: 'up', run: importMemorySources },
      { label: 'Add a document', icon: 'file', run: memoryDocument },
      { label: 'Export memory', icon: 'down', run: exportMemory },
      { label: 'Import memory export', icon: 'up', run: importMemoryPackage },
      { label: 'Refresh', icon: 'refresh', run: loadMemory },
    ]);
  // Shared state store, phase 2 (docs/state-store-design.md section 7): the State tab
  // beside Memory, Inbox and Sources. Deep link: /memory?tab=state (&id=<record id>).
  // Rows are kept as nodes across refreshes, so an open record and a half-typed edit
  // survive a live state_changed refresh.
  var stateUI = (() => {
    const TYPES = [['', 'All'], ['release', 'Releases'], ['service', 'Services'], ['ownership', 'Ownership'], ['decision', 'Decisions'], ['account', 'Accounts']];
    const TYPE_NAME = Object.fromEntries(TYPES.slice(1));
    const TYPE_ONE = { release: 'Release', service: 'Service', ownership: 'Ownership', decision: 'Decision', account: 'Account' };
    // A mirror of STATE_SCHEMAS (server/state-store.ts), only for what the panel offers.
    // The server stays the judge: anything it refuses comes back with its own message.
    const SCHEMA = {
      release: { fields: { backend: { sys: 1 }, panel: { sys: 1 }, pending: { sys: 1 }, liveSince: { sys: 1 }, verifiedAt: {}, verifiedBy: {}, rollback: {} } },
      service: { fields: { host: {}, image: {}, url: {}, health: { noDeclare: 1 } } },
      ownership: { fields: { ownerConversation: {}, since: {}, handoffNote: {} } },
      decision: { strict: 1, fields: { statement: {}, decidedBy: {}, decidedAt: {}, supersedes: {} } },
      account: { fields: { signedIn: { sys: 1, type: 'boolean' }, loginExpiresAt: { sys: 1 }, state: { sys: 1 }, plan: { sys: 1 } } },
    };
    const BASIS_TIP = { observed: 'Observed: seen directly, with evidence', declared: 'Declared: the owner said so', inferred: 'Inferred: reasoned, not seen' };
    const FIELD_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
    const schemaOf = (type, name) => SCHEMA[type]?.fields[name];
    const sysField = (type, name) => !!schemaOf(type, name)?.sys;
    const editable = (type, name) => !sysField(type, name) && !schemaOf(type, name)?.noDeclare && (!SCHEMA[type]?.strict || !!schemaOf(type, name));
    const declarable = type => Object.keys(SCHEMA[type]?.fields || {}).filter(n => editable(type, n));
    const enc = encodeURIComponent;
    const rows = new Map(); // id -> <article>, reused across refreshes
    let typeFilter = '', showRetired = false, timer, serial = 0, missed = false, lastSig = '', changedIds = new Set(), settingsLoaded = false, wantOpen = '';

    async function call(path, body) {
      const r = await engine.api('/api/state/' + path, body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) });
      let data = null; try { data = await r.json(); } catch {}
      if (!r.ok) { const e = new Error(data?.message ? String(data.message) : requestFailureText(r.status)); e.status = r.status; e.body = data || {}; throw e; }
      return data;
    }
    // A Nest 404 for a route that does not exist yet has no `error` code of ours.
    const routeMissing = e => e?.status === 404 && !['not_found'].includes(e.body?.error);

    const val = v => v === null || v === undefined || v === '' ? '<span class="st-none">none</span>' : esc(typeof v === 'string' ? v : JSON.stringify(v));
    const age = ms => { const m = Math.max(0, ms) / 60000; if (m < 1) return 'just now'; if (m < 60) return Math.floor(m) + ' min ago'; const h = m / 60; if (h < 48) return Math.floor(h) + ' h ago'; return Math.floor(h / 24) + ' d ago'; };
    const since = iso => { const t = Date.parse(iso); return Number.isFinite(t) ? age(Date.now() - t) : ''; };
    const when = iso => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t).toLocaleString() : ''; };
    const timeTag = (iso, text = since(iso)) => iso ? `<time datetime="${esc(iso)}" title="${esc(when(iso))}">${esc(text)}</time>` : '';
    const badge = b => `<span class="st-basis st-${esc(b)}" title="${esc(BASIS_TIP[b] || b)}">${esc(b)}</span>`;
    const staleMark = (title = '') => `<span class="st-stale"${title ? ` title="${esc(title)}"` : ''}>stale</span>`;
    const spaces = () => memorySpaces().filter(p => !p.archivedAt);
    function scopeLabel(s) {
      if (!s || s === 'global') return 'Global';
      const i = s.indexOf(':'), kind = s.slice(0, i), id = s.slice(i + 1);
      if (kind === 'space') return 'Project · ' + (spaces().find(p => p.id === id)?.name || id);
      if (kind === 'project') return 'Work · ' + (engine.state().projects.find(p => p.id === id)?.name || id);
      return s;
    }
    const scopeChoices = () => [...spaces().map(p => ['space:' + p.id, 'Project · ' + p.name]), ...engine.state().projects.map(p => ['project:' + p.id, 'Work · ' + p.name])];
    const conversationTitle = (pid, sid) => engine.state().projects.find(p => p.id === pid)?.conversations?.find(c => c.sessionId === sid)?.title || '';
    const conversationLink = (pid, sid, text) => `<a href="/work/${enc(pid)}/${enc(sid)}" data-workspace-link>${esc(text || conversationTitle(pid, sid) || 'Open the conversation')}</a>`;
    // Actor strings end with " · <reason>"; the reason is shown on its own line.
    const actorWho = (actor, reason) => { const a = String(actor || ''); return reason && a.endsWith(' · ' + reason) ? a.slice(0, -(reason.length + 3)) : a; };

    workspace.querySelector('#crMemory .memory-tabs').insertAdjacentHTML('beforeend', '<button id="memoryStateTab" data-state-tab>State</button>');
    $('crMemory').insertAdjacentHTML('beforeend', `<div id="stateView" class="st-view" hidden>
      <div class="st-toolbar">
        <label class="cr-search st-search">${ic('search')}<input id="stateSearch" type="search" placeholder="Search records, ids and values" aria-label="Search state"></label>
        <div class="st-chips" role="group" aria-label="Record type">${TYPES.map(([t, l]) => `<button type="button" class="st-chip" data-state-type="${t}" aria-pressed="${t === '' ? 'true' : 'false'}">${l}</button>`).join('')}</div>
        <div class="st-toolbar-end"><label class="workspace-check st-retired-toggle"><input type="checkbox" id="stateRetired">Show retired</label><button id="stateNew" class="cr-primary" type="button">${ic('plus')} New record</button></div>
      </div>
      <p id="stateNote" class="st-note" role="status"></p>
      <div id="stateList" aria-live="polite"></div>
      <details id="stateSettings" class="st-settings"><summary>${ic('gear')}<span>State settings</span><small>External writes and producer keys</small></summary>
        <div class="st-settings-body">
          <label class="st-switch"><input type="checkbox" role="switch" id="stateExternal"><span><strong>External clients may write state</strong><small>Your own tools on the HTTP /mcp endpoint can create and correct records, logged with the client's name.</small></span></label>
          <p class="st-err" role="alert" id="stateExternalError"></p>
          <div class="st-keys-head"><div><h3>Producer keys</h3><p>A key lets another system, such as a deploy script or a health check, write observed values to the record ids it is scoped to, and nothing else.</p></div><button id="stateKeyNew" class="cr-secondary" type="button">${ic('key')} Create key</button></div>
          <div id="stateKeyList"></div>
        </div>
      </details>
    </div>`);

    const memory = () => $('crMemory');
    const on = () => memory().classList.contains('state-mode');
    const visible = () => on() && !memory().hidden && memory().isConnected && !document.hidden;
    function setUrl(state) {
      const u = new URL(location.href);
      if (state) u.searchParams.set('tab', 'state'); else { u.searchParams.delete('tab'); u.searchParams.delete('id'); }
      if (u.href !== location.href) history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    }
    function enter(updateUrl = true) {
      memory().classList.add('state-mode'); $('stateView').hidden = false;
      document.querySelectorAll('[data-memory-tab]').forEach(b => b.classList.remove('selected'));
      $('memoryStateTab').classList.add('selected'); $('memoryStateTab').setAttribute('aria-current', 'true');
      if (updateUrl) setUrl(true);
      load();
    }
    function leave(updateUrl = true) {
      if (!on()) return;
      memory().classList.remove('state-mode'); $('stateView').hidden = true;
      $('memoryStateTab').classList.remove('selected'); $('memoryStateTab').removeAttribute('aria-current');
      if (updateUrl) setUrl(false);
    }
    // Called by showSection('memory'): the URL decides which tab shows.
    function route() {
      const q = new URLSearchParams(location.search);
      if (q.get('tab') === 'state') { wantOpen = q.get('id') || ''; enter(false); return true; }
      leave(false); return false;
    }
    $('memoryStateTab').onclick = () => enter();
    document.querySelectorAll('[data-memory-tab]').forEach(b => b.addEventListener('click', () => leave()));
    $('stateNew').onclick = () => newRecord();
    $('stateRetired').onchange = e => { showRetired = e.target.checked; load(); };
    $('stateSearch').oninput = () => { clearTimeout(timer); timer = setTimeout(load, 220); };
    $('stateView').querySelectorAll('[data-state-type]').forEach(b => b.onclick = () => {
      typeFilter = b.dataset.stateType;
      $('stateView').querySelectorAll('[data-state-type]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
      load();
    });

    async function load() {
      const my = ++serial; missed = false;
      const q = new URLSearchParams({ status: showRetired ? 'all' : 'active', limit: '200' });
      if (typeFilter) q.set('type', typeFilter);
      const query = $('stateSearch').value.trim(); if (query) q.set('query', query);
      $('stateList').setAttribute('aria-busy', 'true');
      try {
        const data = await call('list?' + q);
        if (my !== serial) return;
        $('stateNote').textContent = '';
        render(data.rows || [], !!(query || typeFilter));
        if (wantOpen) { const a = rows.get(wantOpen); wantOpen = ''; if (a) { expand(a, true); a.scrollIntoView({ block: 'start' }); } }
      } catch (e) {
        if (my !== serial) return;
        $('stateNote').textContent = routeMissing(e) ? 'The state store is not available on this gateway.' : 'Could not load state. ' + e.message;
      } finally { if (my === serial) $('stateList').removeAttribute('aria-busy'); }
    }
    function emptyHtml(filtered) {
      return filtered
        ? `<div class="memory-empty st-empty">${ic('search')}<h3>No records match</h3><p>Try another type or search.</p></div>`
        : `<div class="memory-empty st-empty">${ic('layout')}<h3>No state recorded yet</h3><p>State is the shared, current facts your conversations rely on (what is deployed, what is healthy, who owns what, what was decided), each marked with how it is known.</p></div>`;
    }
    function rowHtml(r) {
      const keys = Object.entries(r.key || {}).slice(0, 4).map(([n, f]) => `<span class="st-kv${f.stale ? ' is-stale' : ''}"><span class="st-k">${esc(n)}</span><span class="st-v">${val(f.value)}</span>${badge(f.basis)}</span>`).join('');
      return `<span class="st-row-title"><strong>${esc(r.title)}</strong><code class="st-id">${esc(r.id)}</code></span>`
        + `<span class="st-keys">${keys || '<span class="st-none">No fields yet</span>'}</span>`
        + `<span class="st-row-end">${r.staleFields?.length ? staleMark('Stale: ' + r.staleFields.join(', ')) : ''}${r.status === 'retired' ? '<span class="st-retired">retired</span>' : ''}${timeTag(r.updatedAt)}<span class="st-chev">${ic('chevron')}</span></span>`;
    }
    let rowSeq = 0;
    function makeRow(r) {
      const a = document.createElement('article'), n = ++rowSeq;
      a.className = 'st-item'; a.dataset.stateId = r.id;
      a.innerHTML = `<button type="button" class="st-row" aria-expanded="false" aria-controls="stDetail${n}"></button><div class="st-detail" id="stDetail${n}" role="region" aria-label="${esc(r.title)}" hidden></div>`;
      a.querySelector('.st-row').onclick = () => a.querySelector('.st-row').getAttribute('aria-expanded') === 'true' ? collapse(a) : expand(a);
      return a;
    }
    function updateRow(a, r) {
      const html = rowHtml(r), b = a.querySelector('.st-row');
      if (b.dataset.html !== html) { b.innerHTML = html; b.dataset.html = html; }
      a.classList.toggle('is-retired', r.status === 'retired'); a.classList.toggle('is-stale', !!r.staleFields?.length);
      a.querySelector('.st-detail').setAttribute('aria-label', r.title);
    }
    function render(list, filtered) {
      const host = $('stateList');
      const groups = TYPES.slice(1).map(([t]) => [t, list.filter(r => r.type === t)]).filter(([, l]) => l.length);
      const keep = new Set(list.map(r => r.id));
      for (const id of [...rows.keys()]) if (!keep.has(id)) rows.delete(id);
      for (const r of list) { let a = rows.get(r.id); if (!a) { a = makeRow(r); rows.set(r.id, a); } updateRow(a, r); }
      const sig = groups.map(([t, l]) => t + ':' + l.map(r => r.id).join(',')).join('|') || 'empty:' + filtered;
      if (sig === lastSig) { groups.forEach(([t, l]) => { const c = host.querySelector(`[data-state-group="${t}"] .st-count`); if (c) c.textContent = l.length; }); return; }
      lastSig = sig;
      if (!groups.length) { host.innerHTML = emptyHtml(filtered); return; }
      host.replaceChildren(...groups.map(([t, l]) => {
        const s = document.createElement('section'); s.className = 'st-group'; s.dataset.stateGroup = t;
        s.setAttribute('aria-label', TYPE_NAME[t]);
        s.innerHTML = `<h2>${esc(TYPE_NAME[t])}<span class="st-count">${l.length}</span></h2>`;
        const box = document.createElement('div'); box.className = 'st-rows'; box.append(...l.map(r => rows.get(r.id))); s.append(box);
        return s;
      }));
    }

    // ---- detail ------------------------------------------------------------
    function collapse(a) { a.querySelector('.st-row').setAttribute('aria-expanded', 'false'); a.classList.remove('open'); a.querySelector('.st-detail').hidden = true; }
    async function expand(a, quiet = false) {
      a.querySelector('.st-row').setAttribute('aria-expanded', 'true'); a.classList.add('open');
      const d = a.querySelector('.st-detail'); d.hidden = false;
      if (!a._detail) d.innerHTML = '<p class="st-muted st-loading">Loading…</p>';
      else if (!quiet) window.rcMotion?.fade?.(d);
      await refreshDetail(a);
    }
    async function fetchDetail(id) {
      const [g, h, p] = await Promise.allSettled([call('get?id=' + enc(id)), call('history?id=' + enc(id) + '&limit=30'), call('pins?entityId=' + enc(id))]);
      if (g.status === 'rejected') throw g.reason;
      return {
        entity: g.value.entity,
        history: h.status === 'fulfilled' ? h.value.revisions || [] : null,
        pins: p.status === 'fulfilled' ? p.value.pins || [] : null,
        pinsMissing: p.status === 'rejected' && routeMissing(p.reason),
      };
    }
    async function refreshDetail(a, keep) {
      try { a._detail = await fetchDetail(a.dataset.stateId); renderDetail(a, keep); }
      catch (e) { a.querySelector('.st-detail').innerHTML = `<p class="st-err">${esc(e.status === 404 ? 'This record no longer exists.' : 'Could not load this record. ' + e.message)}</p>`; }
    }
    function evidenceItem(e) {
      let body;
      switch (e.kind) {
        case 'url': body = /^https?:\/\//i.test(e.ref || '') ? `<a href="${esc(e.ref)}" target="_blank" rel="noopener noreferrer">${esc(e.ref)}</a>` : `<code>${esc(e.ref || '')}</code>`; break;
        case 'message': body = (e.projectId && e.sessionId ? conversationLink(e.projectId, e.sessionId) : '<span>The owner\'s message</span>') + (e.quote ? `<blockquote>${esc(e.quote)}</blockquote>` : ''); break;
        case 'mcp': body = `<code>${esc((e.server || '?') + '.' + (e.tool || '?'))}</code><span class="st-evnote">${e.transcriptChecked ? 'call seen in transcript' : 'external, not verified by x056'}</span>`; break;
        case 'command': body = `<code>${esc(e.ref || '')}</code>${e.exitCode != null ? `<span class="st-evnote">exit ${esc(e.exitCode)}</span>` : ''}`; break;
        default: body = `<code>${esc(e.ref || '')}</code>${e.hash ? `<span class="st-evnote" title="${esc(e.hash)}">${esc(String(e.hash).slice(0, 19))}</span>` : ''}`;
      }
      const checked = e.verified ? `<span class="st-evok" title="Checked by x056">${ic('check')}checked</span>` : '';
      return `<li data-evidence="${esc(e.kind)}"><span class="st-evk">${esc(e.kind)}</span><span class="st-evb">${body}</span>${checked}${e.at ? timeTag(e.at) : ''}</li>`;
    }
    function fieldHtml(type, name, f) {
      const sys = sysField(type, name);
      return `<div class="st-field${f.stale ? ' is-stale' : ''}" data-field="${esc(name)}">
        <div class="st-fhead"><span class="st-fname">${sys ? `<span class="st-lock" title="Set only by the gateway's own producers" role="img" aria-label="System-owned">${ic('lock')}</span>` : ''}${esc(name)}</span>${badge(f.basis)}${f.stale ? staleMark() : ''}${f.unverified ? '<span class="st-unverified" title="Some evidence is not verified by x056">unverified</span>' : ''}</div>
        <div class="st-fval">${val(f.value)}</div>
        <div class="st-fmeta"><span title="${esc(f.by)}">by ${esc(String(f.by || '').slice(0, 90))}</span><span>written ${timeTag(f.at)}</span>${f.staleAfter ? `<span>${f.stale ? 'stale since' : 'stale after'} ${timeTag(f.staleAfter, when(f.staleAfter))}</span>` : ''}</div>
        ${f.evidence?.length ? `<ul class="st-ev" aria-label="Evidence for ${esc(name)}">${f.evidence.map(evidenceItem).join('')}</ul>` : ''}
      </div>`;
    }
    const changeValue = x => x == null ? '<span class="st-none">none</span>' : typeof x === 'object' && 'value' in x ? val(x.value) + badge(x.basis) : val(x);
    function changesHtml(c) {
      const out = [];
      for (const [k, v] of Object.entries(c || {})) {
        if (k === '_meta' && v && typeof v === 'object' && !('before' in v)) for (const [m, x] of Object.entries(v)) out.push([m, x]);
        else out.push([k, v]);
      }
      return out.map(([k, v]) => `<li><span class="st-k">${esc(k)}</span><span class="st-before">${changeValue(v?.before)}</span><span class="st-arrow" aria-label="changed to">→</span><span class="st-after">${changeValue(v?.after)}</span></li>`).join('');
    }
    function historyHtml(h) {
      if (h === null) return '<p class="st-muted">History is not available.</p>';
      if (!h.length) return '<p class="st-muted">No revisions yet.</p>';
      const SHOWN = 6, sorted = [...h].sort((x, y) => y.revision - x.revision);
      return `<ol class="st-hist">${sorted.map((r, i) => `<li data-revision="${r.revision}"${i >= SHOWN ? ' hidden' : ''}><div class="st-hhead"><strong>Revision ${r.revision}</strong>${timeTag(r.at)}</div><div class="st-hactor" title="${esc(r.actor)}">${esc(actorWho(r.actor, r.reason))}</div>${r.reason ? `<p class="st-hreason">${esc(r.reason)}</p>` : ''}<ul class="st-hchanges">${changesHtml(r.changes)}</ul></li>`).join('')}</ol>${sorted.length > SHOWN ? `<button type="button" class="cr-secondary st-small st-more" data-history-more>Show ${sorted.length - SHOWN} older revision${sorted.length - SHOWN === 1 ? '' : 's'}</button>` : ''}`;
    }
    function pinsHtml(d) {
      if (d.pinsMissing) return '<p class="st-muted" data-pins-missing>Pins are not available on this gateway yet.</p>';
      if (d.pins === null) return '<p class="st-muted">Could not load pins.</p>';
      const list = d.pins.map(p => `<li><span>${esc(scopeLabel(p.scopeKey))}</span><button type="button" class="cr-secondary st-small" data-unpin="${esc(p.scopeKey)}" aria-label="Remove pin from ${esc(scopeLabel(p.scopeKey))}">Remove</button></li>`).join('');
      const opts = scopeChoices().filter(([k]) => !d.pins.some(p => p.scopeKey === k)).map(([k, l]) => `<option value="${esc(k)}">${esc(l)}</option>`).join('');
      return `<ul class="st-pinlist">${list || '<li class="st-muted">Not pinned. A pin adds this record to every turn in that project.</li>'}</ul>`
        + (opts ? `<div class="st-pinadd"><select aria-label="Pin in">${opts}</select><button type="button" class="cr-secondary" data-pin-add>${ic('pin')} Pin</button></div>` : '')
        + '<p class="st-err" role="alert" data-pin-error></p>';
    }
    function editHtml(e) {
      const names = [...new Set([...Object.keys(e.fields).filter(n => editable(e.type, n)), ...declarable(e.type)])];
      const strict = !!SCHEMA[e.type]?.strict, retired = e.status === 'retired';
      return `<form class="workspace-form st-form" novalidate>
        <div class="st-fgrid">
          <label>Field<select name="field">${names.map(n => `<option value="${esc(n)}">${esc(n)}${e.fields[n] ? '' : ' (new)'}</option>`).join('')}${strict ? '' : '<option value="__new">New field…</option>'}</select></label>
          <label data-newname hidden>Field name<input name="newName" maxlength="40" autocomplete="off" placeholder="region"></label>
          <label class="st-wide">Value<input name="value" maxlength="2000" autocomplete="off"></label>
          <label class="st-wide">Reason<input name="reason" maxlength="200" autocomplete="off" placeholder="Why this is right (kept in history)"></label>
        </div>
        <p class="st-hint">Saved as ${badge('declared')}, your word, checked against revision ${e.revision}. Locked fields are written only by the gateway.</p>
        <p class="st-err" role="alert" data-edit-error></p>
        <footer><button type="button" class="cr-secondary" data-set-status="${retired ? 'active' : 'retired'}">${retired ? 'Restore record' : 'Retire record'}</button><button class="cr-primary" data-save>Save as declared</button></footer>
      </form>`;
    }
    function renderDetail(a, keep) {
      const d = a._detail, e = d.entity, host = a.querySelector('.st-detail');
      const fields = Object.entries(e.fields || {});
      const owner = e.owner ? `<span>Created by ${conversationLink(e.owner.projectId, e.owner.sessionId)}</span>` : '';
      host.innerHTML = `<div class="st-dmeta"><span>Revision <strong data-revision>${e.revision}</strong></span><span>${esc(scopeLabel(e.scope))}</span><span class="st-status-${esc(e.status)}">${esc(e.status === 'retired' ? 'Retired' : 'Active')}</span><span>Updated ${timeTag(e.updatedAt)}</span>${owner}</div>
        <p class="st-changed" data-changed hidden></p>
        <div class="st-fields">${fields.map(([n, f]) => fieldHtml(e.type, n, f)).join('') || '<p class="st-muted">No fields yet.</p>'}</div>
        <div class="st-dcols"><section class="st-sec st-history"><h3>History</h3>${historyHtml(d.history)}</section><section class="st-sec st-pins"><h3>Pinned in</h3><div data-pins>${pinsHtml(d)}</div></section></div>
        <section class="st-sec st-edit"><h3>Edit as owner</h3>${editHtml(e)}</section>`;
      wireDetail(a, keep);
    }
    function parseValue(e, name, raw) {
      const kind = schemaOf(e.type, name)?.type || (e.fields[name] ? typeof e.fields[name].value : 'string');
      const s = raw.trim();
      if (kind === 'boolean') { if (s === 'true') return true; if (s === 'false') return false; throw new Error(name + ' takes true or false.'); }
      if (kind === 'number') { const n = Number(s); if (s === '' || !Number.isFinite(n)) throw new Error(name + ' takes a number.'); return n; }
      if (s === '' && (kind === 'string|null' || e.fields[name]?.value === null)) return null;
      return raw;
    }
    function wireDetail(a, keep) {
      const e = a._detail.entity, host = a.querySelector('.st-detail'), form = host.querySelector('.st-form'), el = form.elements;
      const err = form.querySelector('[data-edit-error]');
      const fill = () => {
        const isNew = el.field.value === '__new';
        form.querySelector('[data-newname]').hidden = !isNew;
        const cur = e.fields[el.field.value];
        el.value.value = cur && cur.value !== null && cur.value !== undefined ? (typeof cur.value === 'string' ? cur.value : JSON.stringify(cur.value)) : '';
      };
      el.field.onchange = () => { fill(); if (el.field.value === '__new') el.newName.focus(); };
      fill();
      a._dirty = false;
      if (keep) { if ([...el.field.options].some(o => o.value === keep.field)) el.field.value = keep.field; el.newName.value = keep.newName || ''; el.value.value = keep.value ?? ''; el.reason.value = keep.reason || ''; form.querySelector('[data-newname]').hidden = el.field.value !== '__new'; a._dirty = true; }
      form.addEventListener('input', () => { a._dirty = true; });
      const send = async (button, body, done) => {
        err.textContent = '';
        button.disabled = true; button.setAttribute('aria-busy', 'true');
        try {
          const res = await call('set', body);
          a._detail.entity = res.entity;
          await refreshDetail(a);
          load();
          toast(done + ' Revision ' + res.entity.revision + '.');
          if (res.conflicts?.length) toast('Saved, and noted a conflict on ' + res.conflicts.map(c => c.field).join(', ') + '.');
        } catch (x) {
          if (x.status === 409 && x.body?.current) {
            const saved = { field: el.field.value, newName: el.newName.value, value: el.value.value, reason: el.reason.value }, cur = x.body.current;
            a._detail.entity = cur; renderDetail(a, saved);
            const f = cur.fields?.[x.body.field || saved.field];
            const note = a.querySelector('[data-edit-error]');
            note.innerHTML = `${esc(x.message)}<span class="st-current">Current value${f ? `: <strong>${val(f.value)}</strong>${badge(f.basis)}` : ': none'} at revision ${cur.revision}. Save again to write over it.</span>`;
            note.closest('.st-sec')?.scrollIntoView({ block: 'nearest' });
            return;
          }
          err.textContent = x.message;
        } finally { if (button.isConnected) { button.disabled = false; button.removeAttribute('aria-busy'); } }
      };
      form.onsubmit = ev => {
        ev.preventDefault();
        const name = el.field.value === '__new' ? el.newName.value.trim() : el.field.value, reason = el.reason.value.trim();
        if (!FIELD_RE.test(name)) { err.textContent = 'Field name: a letter, then letters, digits or _ (up to 40).'; (el.field.value === '__new' ? el.newName : el.field).focus(); return; }
        if (sysField(e.type, name)) { err.textContent = name + ' is set only by the gateway.'; return; }
        if (!reason) { err.textContent = 'Write a reason. It is kept in the history.'; el.reason.focus(); return; }
        let value; try { value = parseValue(e, name, el.value.value); } catch (x) { err.textContent = x.message; el.value.focus(); return; }
        send(form.querySelector('[data-save]'), { id: e.id, expectedRevision: e.revision, fields: { [name]: { value, basis: 'declared' } }, reason }, 'Saved.');
      };
      form.querySelector('[data-set-status]').onclick = ev => {
        const status = ev.currentTarget.dataset.setStatus, reason = el.reason.value.trim();
        if (!reason) { err.textContent = (status === 'retired' ? 'Retiring' : 'Restoring') + ' needs a reason. Write it in Reason.'; el.reason.focus(); return; }
        send(ev.currentTarget, { id: e.id, expectedRevision: e.revision, status, fields: {}, reason }, status === 'retired' ? 'Retired.' : 'Restored.');
      };
      const more = host.querySelector('[data-history-more]');
      if (more) more.onclick = () => { host.querySelectorAll('.st-hist>li[hidden]').forEach(li => { li.hidden = false; }); more.remove(); };
      wirePins(a);
    }
    function wirePins(a) {
      const e = a._detail.entity, box = a.querySelector('[data-pins]');
      const pin = async (scope, pinned, button) => {
        const out = box.querySelector('[data-pin-error]'); if (out) out.textContent = '';
        button.disabled = true;
        try {
          await call('pins', { scope, entityId: e.id, pinned });
          a._detail.pins = (await call('pins?entityId=' + enc(e.id))).pins || [];
          box.innerHTML = pinsHtml(a._detail); wirePins(a);
          toast(pinned ? 'Pinned in ' + scopeLabel(scope) + '.' : 'Pin removed.');
        } catch (x) { if (button.isConnected) button.disabled = false; const o = box.querySelector('[data-pin-error]'); if (o) o.textContent = x.message; }
      };
      box.querySelectorAll('[data-unpin]').forEach(b => b.onclick = () => pin(b.dataset.unpin, false, b));
      const add = box.querySelector('[data-pin-add]');
      if (add) add.onclick = () => pin(box.querySelector('select').value, true, add);
    }

    // ---- live --------------------------------------------------------------
    function changed(data) {
      if (data?.id) changedIds.add(data.id);
      if (!visible()) { missed = true; return; }
      clearTimeout(timer);
      timer = setTimeout(() => {
        const ids = changedIds; changedIds = new Set();
        load();
        for (const id of ids) {
          const a = rows.get(id);
          if (!a || a.querySelector('.st-row').getAttribute('aria-expanded') !== 'true' || !a._detail) continue;
          if (data?.revision && a._detail.entity.revision >= data.revision && ids.size === 1) continue;
          if (a._dirty || a.contains(document.activeElement) && document.activeElement.matches('input,select,textarea')) {
            const note = a.querySelector('[data-changed]');
            if (note) { note.hidden = false; note.innerHTML = 'This record changed while you were editing. Saving will be checked against the revision you see. <button type="button" class="cr-secondary st-small">Reload record</button>'; note.querySelector('button').onclick = () => refreshDetail(a); }
          } else refreshDetail(a);
        }
      }, 400);
    }
    document.addEventListener('visibilitychange', () => { if (missed && visible()) { missed = false; changed({}); } });

    // ---- new record --------------------------------------------------------
    function newRecord() {
      const start = typeFilter || 'service';
      const scopes = [['global', 'Global (everywhere)'], ...scopeChoices()].map(([k, l]) => `<option value="${esc(k)}">${esc(l)}</option>`).join('');
      const d = workspaceDialog('New state record', `<form class="workspace-form st-new" novalidate>
        <div class="memory-form-grid"><label>Type<select name="type">${TYPES.slice(1).map(([t]) => `<option value="${t}" ${t === start ? 'selected' : ''}>${TYPE_ONE[t]}</option>`).join('')}</select></label><label>Slug<input name="slug" required maxlength="80" autocomplete="off" placeholder="graytern-backend" spellcheck="false"></label></div>
        <p class="st-hint" data-id-preview></p>
        <label>Title<input name="title" required maxlength="120" autocomplete="off" placeholder="GrayTern backend"></label>
        <label>Scope<select name="scope">${scopes}</select></label>
        <div class="memory-form-grid"><label>First field<input name="field" required maxlength="40" autocomplete="off" list="stateNewFields" spellcheck="false"></label><label>Value<input name="value" required maxlength="2000" autocomplete="off"></label></div>
        <datalist id="stateNewFields"></datalist>
        <label>Reason<input name="reason" required maxlength="200" autocomplete="off" placeholder="Why this record exists"></label>
        <p class="st-hint">Written as ${badge('declared')}, your word. Agents and producers add observed and inferred values later.</p>
        <p class="st-err" role="alert"></p>
        <footer><button type="button" class="cr-secondary" data-cancel>Cancel</button><button class="cr-primary">Create record</button></footer>
      </form>`);
      d.classList.add('st-new-dialog');
      const f = d.querySelector('form'), el = f.elements, out = f.querySelector('[role=alert]');
      const sync = () => {
        const t = el.type.value, names = declarable(t), strict = !!SCHEMA[t]?.strict;
        d.querySelector('#stateNewFields').innerHTML = names.map(n => `<option value="${esc(n)}">`).join('');
        if (t === 'decision') { el.field.value = 'statement'; el.field.readOnly = true; el.value.placeholder = 'What was decided'; }
        else { el.field.readOnly = false; if (!el.field.value || el.field.value === 'statement' && !names.includes('statement')) el.field.value = names[0] || ''; el.value.placeholder = ''; }
        el.field.setAttribute('aria-description', strict ? 'Decisions start with their statement.' : 'Suggestions are the fields this type knows; any name works.');
        f.querySelector('[data-id-preview]').innerHTML = 'Record id <code>' + esc(t + ':' + (el.slug.value.trim() || '<slug>')) + '</code>';
      };
      el.type.onchange = () => { if (!el.field.readOnly) el.field.value = ''; sync(); };
      el.slug.oninput = sync; sync();
      f.querySelector('[data-cancel]').onclick = () => d.close();
      f.onsubmit = async ev => {
        ev.preventDefault(); out.textContent = '';
        const t = el.type.value, slug = el.slug.value.trim(), name = el.field.value.trim(), reason = el.reason.value.trim(), title = el.title.value.trim();
        if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(slug)) { out.textContent = 'Slug: lowercase letters, digits, dot, dash or underscore, starting with a letter or digit.'; el.slug.focus(); return; }
        if (!title) { out.textContent = 'A title is required.'; el.title.focus(); return; }
        if (!FIELD_RE.test(name)) { out.textContent = 'Field name: a letter, then letters, digits or _ (up to 40).'; el.field.focus(); return; }
        if (sysField(t, name)) { out.textContent = name + ' is set only by the gateway.'; el.field.focus(); return; }
        if (!el.value.value.trim()) { out.textContent = t === 'decision' ? 'A decision needs its statement.' : 'A value is required.'; el.value.focus(); return; }
        if (!reason) { out.textContent = 'Write a reason. It is kept in the history.'; el.reason.focus(); return; }
        const button = f.querySelector('.cr-primary'); button.disabled = true;
        try {
          const id = t + ':' + slug;
          await call('set', { id, expectedRevision: 0, title, scope: el.scope.value, fields: { [name]: { value: el.value.value, basis: 'declared' } }, reason });
          d.close(); toast('Record created.');
          if (typeFilter && typeFilter !== t) $('stateView').querySelector('[data-state-type=""]').click();
          wantOpen = id; await load();
        } catch (x) { out.textContent = x.message; button.disabled = false; }
      };
      el.slug.focus();
    }

    // ---- settings + producer keys -------------------------------------------
    $('stateSettings').addEventListener('toggle', () => { if ($('stateSettings').open && !settingsLoaded) { settingsLoaded = true; loadSettings(); } });
    async function loadSettings() {
      const sw = $('stateExternal'), out = $('stateExternalError');
      sw.disabled = true; out.textContent = '';
      try { const s = await call('settings'); sw.checked = !!s.allowExternalStateWrites; sw.disabled = false; sw.dataset.loaded = '1'; }
      catch (e) { out.textContent = 'Could not read the setting. ' + e.message; }
      loadKeys();
    }
    $('stateExternal').onchange = async e => {
      const sw = e.target, want = sw.checked, out = $('stateExternalError');
      sw.disabled = true; out.textContent = '';
      try { const s = await call('settings', { allowExternalStateWrites: want }); sw.checked = !!s.allowExternalStateWrites; toast(sw.checked ? 'External clients may write state.' : 'External state writes are off.'); }
      catch (x) { sw.checked = !want; out.textContent = x.message; }
      finally { sw.disabled = false; }
    };
    async function loadKeys() {
      const host = $('stateKeyList');
      try {
        const { keys = [] } = await call('keys');
        $('stateKeyNew').hidden = false;
        host.innerHTML = keys.length ? `<ul class="st-keylist">${keys.map(k => `<li class="${k.revokedAt ? 'is-revoked' : ''}" data-key="${esc(k.id)}"><div class="st-keymain"><strong>${esc(k.name)}</strong><span class="st-prefixes">${(k.prefixes || []).map(p => `<code>${esc(p)}</code>`).join('')}</span></div><div class="st-keymeta"><span>Created ${timeTag(k.createdAt, when(k.createdAt))}</span><span>${k.lastUsedAt ? 'Last used ' + timeTag(k.lastUsedAt) : 'Never used'}</span>${k.revokedAt ? `<span class="st-revoked">Revoked ${timeTag(k.revokedAt)}</span>` : ''}</div>${k.revokedAt ? '' : `<button type="button" class="cr-secondary st-small" data-revoke="${esc(k.id)}">Revoke</button>`}</li>`).join('')}</ul>` : '<p class="st-muted">No producer keys yet.</p>';
        host.querySelectorAll('[data-revoke]').forEach(b => b.onclick = async () => {
          const k = keys.find(x => x.id === b.dataset.revoke);
          if (!(await engine.confirm({ title: 'Revoke "' + (k?.name || 'key') + '"?', message: 'Systems using this key can no longer write state. This cannot be undone.', confirmText: 'Revoke key', danger: true }))) return;
          b.disabled = true;
          try { await call('keys/revoke', { id: b.dataset.revoke }); toast('Key revoked.'); loadKeys(); }
          catch (x) { b.disabled = false; toast(x.message); }
        });
      } catch (e) {
        if (routeMissing(e)) { $('stateKeyNew').hidden = true; host.innerHTML = '<p class="st-muted" data-keys-missing>Producer keys are not available on this gateway yet.</p>'; }
        else host.innerHTML = `<p class="st-err">Could not load keys. ${esc(e.message)}</p>`;
      }
    }
    $('stateKeyNew').onclick = () => {
      const d = workspaceDialog('Create producer key', `<form class="workspace-form st-keyform" novalidate>
        <label>Name<input name="name" required maxlength="60" autocomplete="off" placeholder="GrayTern deploy script"></label>
        <label>Record id prefixes<textarea name="prefixes" rows="3" required spellcheck="false" placeholder="release:graytern-&#10;service:graytern-"></textarea><small>One per line or comma separated. The key may write only records whose id starts with one of these.</small></label>
        <p class="st-err" role="alert"></p>
        <footer><button type="button" class="cr-secondary" data-cancel>Cancel</button><button class="cr-primary">Create key</button></footer>
      </form>`);
      d.classList.add('st-key-dialog');
      const f = d.querySelector('form'), out = f.querySelector('[role=alert]');
      f.querySelector('[data-cancel]').onclick = () => d.close();
      f.onsubmit = async ev => {
        ev.preventDefault(); out.textContent = '';
        const name = f.elements.name.value.trim(), prefixes = f.elements.prefixes.value.split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
        if (!name) { out.textContent = 'Give the key a name.'; f.elements.name.focus(); return; }
        if (!prefixes.length) { out.textContent = 'Add at least one record id prefix.'; f.elements.prefixes.focus(); return; }
        const button = f.querySelector('.cr-primary'); button.disabled = true;
        try {
          const res = await call('keys', { name, prefixes });
          f.innerHTML = `<p class="st-secret-warn" role="status">${ic('lock')}<span>Copy this secret now. It will not be shown again.</span></p>
            <div class="st-secret"><code data-secret>${esc(res.secret)}</code><button type="button" class="cr-secondary" data-copy>${ic('copy')} Copy</button></div>
            <p class="st-hint">Key <strong>${esc(res.key?.name || name)}</strong> may write records whose id starts with ${(res.key?.prefixes || prefixes).map(p => `<code>${esc(p)}</code>`).join('')}</p>
            <footer><button type="button" class="cr-primary" data-done>Done</button></footer>`;
          f.querySelector('[data-copy]').onclick = async e => {
            try { await navigator.clipboard.writeText(res.secret); e.currentTarget.lastChild.textContent = ' Copied'; }
            catch { const r = document.createRange(); r.selectNodeContents(f.querySelector('[data-secret]')); getSelection().removeAllRanges(); getSelection().addRange(r); toast('Select and copy the secret.'); }
          };
          f.querySelector('[data-done]').onclick = () => d.close();
          loadKeys();
        } catch (x) { out.textContent = x.message; button.disabled = false; }
      };
      f.elements.name.focus();
    };

    return { route, leave, changed, active: on, reload: load };
  })();

  async function showMemoryEntry(id) {
    const d = workspaceDialog('Memory', '<div class="memory-detail">Loading…</div>');
    d.classList.add('memory-detail-dialog');
    async function load() {
      try {
        const data = await memoryRequestApi('entry?id=' + encodeURIComponent(id));
        if (!d.open) return;
        const e = data.entry;
        d.querySelector('h2').textContent = e.title;
        const body = d.querySelector('.memory-detail');
        body.innerHTML = `<div class="memory-detail-meta"><span class="memory-kind">${esc(e.status)}</span><span>${esc(e.kind)} · v${e.revision} · ${esc(memoryProjectName(e.spaceId||e.projectId))}</span></div><div class="memory-content">${esc(e.content)}</div><div class="memory-detail-actions"><button class="cr-primary" data-edit>${e.status === 'proposed' ? 'Review & confirm' : 'Edit memory'}</button><button class="cr-secondary" data-memory-share>Share with Projects</button><button class="cr-secondary" data-memory-use>Use in a conversation</button><button class="cr-secondary" data-more>More</button></div><dl class="memory-properties"><dt>Available in</dt><dd>${esc(e.scope === 'global' ? 'Entire workspace' : e.scope === 'shared' ? [e.projectId, ...e.sharedProjectIds].map(memoryProjectName).join(', ') : e.scope === 'conversation' ? 'This conversation' : memoryProjectName(e.spaceId||e.projectId))}</dd><dt>Providers</dt><dd>${esc(e.providers.map(providerName).join(', '))}</dd><dt>Updated</dt><dd>${esc(memoryDate(e.updatedAt))} by ${esc(e.actor)}</dd>${e.expiresAt ? `<dt>Expires</dt><dd>${esc(memoryDate(e.expiresAt))}</dd>` : ''}</dl><h3>Sources <small>${data.sources.length}</small></h3><div class="memory-evidence">${data.sources.map((s) => (s.current ? `<button class="memory-context-row" data-memory-source="${esc(s.id)}"><span>${esc(s.label)}${s.hash !== s.current.hash ? ' <em>Source changed</em>' : ''}${s.current.excluded ? ' <em>Excluded</em>' : ''}</span><small>${esc(memoryDate(s.at))}</small></button>${s.original && s.hash !== s.current.hash ? `<button class="cr-text-button" data-original="${esc(s.id)}" data-source-hash="${esc(s.hash)}">View original source version</button>` : ''}` : `<div class="memory-meta">${esc(s.label)}${s.ref ? ' · ' + esc(s.ref) : ''}</div>`)).join('') || '<p class="cr-note">Manual note. No source attached.</p>'}</div><div class="memory-section-title"><h3>Relationships</h3><button class="cr-text-button" data-link>Link memory</button></div>${data.related.map((r) => `<div class="memory-related"><button class="cr-text-button" data-related="${esc(r.entry.id)}">${esc(r.entry.title)}</button><small>${esc(r.kind.replace('_', ' '))}</small><button class="cr-icon" data-unlink="${esc(r.id)}" aria-label="Remove relationship">${ic('x')}</button></div>`).join('') || '<p class="cr-note">No linked memories.</p>'}<details class="memory-revisions"><summary>Version history · ${data.revisions.length}</summary>${data.revisions.map((v) => `<details><summary>v${v.revision} · ${esc(v.status)} · ${esc(memoryDate(v.updatedAt))}</summary><div class="memory-content">${esc(v.content)}</div>${v.revision !== e.revision ? `<button class="cr-secondary" data-restore="${v.revision}">Restore as proposal</button>` : ''}</details>`).join('')}</details>`;
        body.querySelector('[data-memory-share]').onclick=()=>shareMemory({kind:'entry',id:e.id,version:String(e.revision),title:e.title,owner:memoryOwner(e.spaceId||e.projectId)});
        body.querySelector('[data-memory-use]').onclick=()=>referenceMemory(undefined,{kind:'entry',id:e.id,version:String(e.revision)});
        body.querySelector('[data-edit]').onclick = () =>
          editMemory(e, () => {
            load();
            loadMemory();
          }, e.status === 'proposed');
        body.querySelector('[data-more]').onclick = (event) =>
          openMenu(event.currentTarget, [
            ...(window.rcProjectSpaces?.enabled()&&engine.state().projects.find(p=>p.id===e.projectId)?.parentProjectId?[{label:'Share with Project',icon:'share',run:()=>{const parentId=engine.state().projects.find(p=>p.id===e.projectId).parentProjectId;editMemory({...e,id:undefined,revision:undefined,projectId:parentId,sessionId:undefined,scope:'project',sources:[...e.sources,{label:e.title+' v'+e.revision,projectId:e.projectId,ref:'memory:'+e.id+':'+e.revision}]},loadMemory);}}]:[]),
            {
              label: e.pinned ? 'Unpin from context' : 'Pin for automatic context',
              icon: 'pin',
              run: () => change({ pinned: !e.pinned }),
            },
            {
              label: 'Archive',
              icon: 'folder',
              disabled: e.status === 'archived',
              run: () => change({ status: 'archived' }),
            },
            {
              label: 'Restore to review inbox',
              icon: 'history',
              disabled: e.status === 'proposed',
              run: () => change({ status: 'proposed' }),
            },
            {
              label: 'Move to trash',
              icon: 'x',
              disabled: e.status === 'deleted',
              run: () => change({ status: 'deleted' }),
            },
          ]);
        async function change(patch) {
          try {
            await memoryRequestApi('entry', { id: e.id, revision: e.revision, entry: patch });
            load();
            loadMemory();
          } catch (err) {
            toast(err.message);
          }
        }
        body
          .querySelectorAll('[data-original]')
          .forEach(
            (b) => (b.onclick = () => showMemorySourceRevision(b.dataset.original, b.dataset.sourceHash)),
          );
        body
          .querySelectorAll('[data-memory-source]')
          .forEach((b) => (b.onclick = () => showMemorySource(b.dataset.memorySource)));
        body
          .querySelectorAll('[data-related]')
          .forEach((b) => (b.onclick = () => showMemoryEntry(b.dataset.related)));
        body.querySelector('[data-link]').onclick = () => linkMemory(e, load);
        body.querySelectorAll('[data-unlink]').forEach(
          (b) =>
            (b.onclick = async () => {
              try {
                await memoryRequestApi('unlink', { id: b.dataset.unlink });
                load();
              } catch (err) {
                toast(err.message);
              }
            }),
        );
        body.querySelectorAll('[data-restore]').forEach(
          (b) =>
            (b.onclick = async () => {
              try {
                await memoryRequestApi('restore-revision', {
                  id: e.id,
                  revision: e.revision,
                  restoreRevision: Number(b.dataset.restore),
                });
                load();
                loadMemory();
              } catch (err) {
                toast(err.message);
              }
            }),
        );
      } catch (err) {
        d.querySelector('.memory-detail').textContent = err.message;
      }
    }
    load();
  }
  document.addEventListener('x056:open-memory',event=>{if(event.detail?.id)showMemoryEntry(event.detail.id);});
  function editMemory(entry = {}, after = loadMemory, reviewing = false) {
    const pid =
        entry.spaceId || entry.projectId ||
        $('memoryProject').value ||
        engine.state().projectId ||
        engine.state().projects[0]?.id ||
        '',
      status = reviewing ? 'confirmed' : entry.id ? (entry.status === 'confirmed' ? 'confirmed' : 'proposed') : (entry.status || 'confirmed'),
      applies = entry.scope==='conversation'?'conversation':entry.scope==='global'?'global':entry.scope==='shared'?'shared':'here';
    const d = workspaceDialog(
      entry.id ? 'Edit memory' : 'New memory',
      `<form class="workspace-form memory-editor"><label>Title<input name="title" required maxlength="180" value="${esc(entry.title || '')}" placeholder="One line: the fact, decision or preference"></label><label>Details<textarea name="content" rows="6" required maxlength="64000" placeholder="What should future conversations know, and why?">${esc(entry.content || '')}</textarea></label><label>Applies to<select name="applies">${[['here', pid.startsWith('space_') ? 'This Project' : 'This Work project or Chat'],['conversation','This conversation only'],['global','Everywhere']].map(([v,l])=>`<option value="${v}" ${v===applies?'selected':''}>${l}</option>`).join('')}${entry.scope==='shared'?'<option value="shared" selected>Selected projects</option>':''}</select></label><details class="memory-advanced" ${entry.id&&(entry.scope==='shared'||entry.expiresAt||entry.tags?.length)?'open':''}><summary>More options</summary><div class="memory-form-grid"><label>Type<select name="kind">${[...memoryKinds,...(entry.kind==='context'?['context']:[])].map((k) => `<option ${k === (entry.kind || 'fact') ? 'selected' : ''}>${k}</option>`).join('')}</select></label><label>Owning project<select name="projectId">${memoryOptions(pid, false)}</select></label><label>Review status<select name="status"><option value="confirmed" ${status === 'confirmed' ? 'selected' : ''}>Confirmed</option><option value="proposed" ${status === 'proposed' ? 'selected' : ''}>Needs review</option></select></label></div><label data-conversation-field>Conversation<select name="sessionId"></select></label><label class="workspace-check"><input type="checkbox" name="shareToggle" ${entry.scope==='shared'?'checked':''}>Share with specific projects instead</label><fieldset class="memory-share" data-shared-field><legend>Share with projects</legend>${engine
        .state()
        .projects.map(
          (p) =>
            `<label class="workspace-check"><input name="sharedProjectIds" type="checkbox" value="${esc(p.id)}" ${(entry.sharedProjectIds || []).includes(p.id) ? 'checked' : ''}>${esc(p.name)}</label>`,
        )
        .join('')}</fieldset><label>Tags<input name="tags" value="${esc((entry.tags || []).join(', '))}" placeholder="architecture, deployment"></label><label>Expires<input type="date" name="expiresAt" value="${entry.expiresAt ? new Date(entry.expiresAt).toISOString().slice(0, 10) : ''}"></label><label class="workspace-check"><input type="checkbox" name="pinned" ${entry.pinned ? 'checked' : ''}>Always include, even when it does not match the prompt</label>${['claude','codex'].map((p) => `<input type="checkbox" name="providers" value="${p}" hidden ${!entry.providers || entry.providers.includes(p) ? 'checked' : ''}>`).join('')}</details>${entry.sources?.some((s) => s.id) ? '<label class="workspace-check"><input type="checkbox" name="reviewSources">I reviewed the current source versions</label>' : ''}<p role="alert"></p><footer><button type="button" class="cr-secondary" data-cancel>Cancel</button><button class="cr-primary">Save memory</button></footer></form>`,
    );
    d.classList.add('memory-editor-dialog');
    const f = d.querySelector('form');
    if (reviewing) {
      d.querySelector('h2').textContent = 'Review memory';
      const updateLabel = () => { f.querySelector('button.cr-primary').textContent = f.elements.status.value === 'confirmed' ? 'Confirm memory' : 'Save for later review'; };
      f.elements.status.onchange = updateLabel;
      updateLabel();
    }
    // The three "Applies to" choices map onto the store's scopes; sharing with
    // specific projects is the one case that needs its own list.
    const scopeOf=()=>{const isSpace=f.elements.projectId.value.startsWith('space_'),a=f.elements.applies.value;if(f.elements.shareToggle.checked)return 'shared';if(a==='conversation')return 'conversation';if(a==='global')return 'global';return isSpace?'space':'project';};
    function fields() {
      f.elements.projectId.disabled=!!entry.id;
      const scope=scopeOf();
      d.querySelector('[data-conversation-field]').hidden = scope !== 'conversation';
      d.querySelector('[data-shared-field]').hidden = scope !== 'shared';
      f.elements.applies.disabled = f.elements.shareToggle.checked;
      const chosen = f.elements.sessionId.value || entry.sessionId || engine.state().sessionId;
      f.elements.sessionId.innerHTML = cards()
        .filter((c) => c.p.id === f.elements.projectId.value)
        .map(
          (c) =>
            `<option value="${esc(c.c.sessionId)}" ${c.c.sessionId === chosen ? 'selected' : ''}>${esc(c.c.title)}</option>`,
        )
        .join('');
    }
    fields();
    f.elements.applies.onchange = fields;
    f.elements.shareToggle.onchange = fields;
    f.elements.projectId.onchange = fields;
    f.querySelector('[data-cancel]').onclick = () => d.close();
    f.onsubmit = async (event) => {
      event.preventDefault();
      const button = f.querySelector('button.cr-primary');
      button.disabled = true;
      try {
        let sources = entry.sources || [];
        if (f.elements.reviewSources?.checked)
          sources = await Promise.all(
            sources.map(async (s) =>
              s.id
                ? { ...s, hash: (await memoryRequestApi('source?id=' + encodeURIComponent(s.id))).hash }
                : s,
            ),
          );
        const change = {
          title: f.elements.title.value,
          content: f.elements.content.value,
          kind: f.elements.kind.value,
          status: f.elements.status.value,
          ...memoryOwner(f.elements.projectId.value),
          scope: scopeOf(),
          sessionId: scopeOf() === 'conversation' ? f.elements.sessionId.value : '',
          sharedProjectIds: [...f.querySelectorAll('[name=sharedProjectIds]:checked')].map((x) => x.value),
          providers: [...f.querySelectorAll('[name=providers]:checked')].map((x) => x.value),
          tags: f.elements.tags.value
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean),
          pinned: f.elements.pinned.checked,
          expiresAt: f.elements.expiresAt.value
            ? new Date(f.elements.expiresAt.value + 'T23:59:59').getTime()
            : null,
          sources,
        };
        const saved = await memoryRequestApi('entry', {
          id: entry.id,
          revision: entry.revision,
          entry: change,
        });
        d.close();
        toast(saved.status === 'confirmed' ? 'Memory confirmed.' : 'Saved to the review inbox.');
        after(saved);
      } catch (err) {
        f.querySelector('[role=alert]').textContent = err.message;
      } finally {
        button.disabled = false;
      }
    };
  }
  async function showMemorySourceRevision(id, hash, passageId) {
    const d = workspaceDialog('Original source version', '<div data-original-body>Loading…</div>');
    d.classList.add('memory-detail-dialog');
    try {
      const source = await memoryRequestApi('source?' + new URLSearchParams({ id, hash }));
      if (!d.open) return;
      const passages=source.document?await memoryRequestApi('source/read?'+new URLSearchParams({id,versionId:hash,...(passageId?{passageId}:{}),limit:5})):null;
      if(!d.open)return;
      d.querySelector('[data-original-body]').innerHTML =
        `<p class="memory-meta">${esc(source.title)} · ${esc(memoryDate(source.at))}</p>${passages?passages.items.map(p=>`<p class="memory-meta">${esc(memoryLocator(p.locator))}</p><div class="memory-content">${esc(p.text)}</div>`).join('')+`<p class="cr-note">${passages.items.length} of ${passages.total} passages in this selection.</p><button class="cr-secondary" data-download-citation>Download cited file version</button>`:`<div class="memory-content">${esc(source.content)}</div>`}<button class="cr-secondary" data-current>View current source</button>`;
      if(passages)d.querySelector('[data-download-citation]').onclick=async()=>{try{const response=await engine.api(passages.downloadPath);if(!response.ok)throw new Error('Cited file unavailable');const url=URL.createObjectURL(await response.blob()),a=document.createElement('a');a.href=url;a.download=source.title;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(e){toast(e.message);}};
      d.querySelector('[data-current]').onclick = () => showMemorySource(id);
    } catch (err) {
      d.querySelector('[data-original-body]').textContent = err.message;
    }
  }
  async function showMemorySource(id) {
    const d = workspaceDialog('Source', '<div data-source-body>Loading…</div>');
    d.classList.add('memory-detail-dialog');
    try {
      const s = await memoryRequestApi('source?id=' + encodeURIComponent(id));
      if(s.document){d.close();return showDocumentSource(id);}
      if (!d.open) return;
      d.querySelector('h2').textContent = s.title;
      d.querySelector('[data-source-body]').innerHTML =
        `<p class="memory-meta">${esc(s.kind)} · ${esc(memoryProjectName(s.spaceId||s.projectId))} · ${esc(memoryDate(s.at))}</p><div class="memory-content memory-source-content">${esc(s.content)}</div>${s.ref ? `<p class="memory-source-ref">${esc(s.ref)}</p>` : ''}<div class="workspace-actions"><button class="cr-primary" data-promote ${s.excluded ? 'disabled' : ''}>Create memory</button><button class="cr-secondary" data-source-share>Share with Projects</button><button class="cr-secondary" data-source-use>Use in a conversation</button><button class="cr-secondary" data-exclude>${s.excluded ? 'Restore source' : 'Exclude source'}</button>${s.sessionId ? '<button class="cr-text-button" data-origin>Open source conversation</button>' : ''}</div><p class="cr-note">Excluding a source also prevents memories based on it from being injected.</p>`;
      d.querySelector('[data-source-share]').onclick=()=>shareMemory({kind:'source',id:s.id,version:s.versionId||s.hash,title:s.title,owner:memoryOwner(s.spaceId||s.projectId)});
      d.querySelector('[data-source-use]').onclick=()=>referenceMemory(undefined,{kind:'source',id:s.id,version:s.versionId||s.hash});
      d.querySelector('[data-promote]').onclick = async () => {
        try {
          const result = await memoryRequestApi('source/promote', { id });
          editMemory(result.entry, () => {
            loadMemory();
            d.close();
          });
        } catch (err) {
          toast(err.message);
        }
      };
      d.querySelector('[data-exclude]').onclick = async () => {
        try {
          await memoryRequestApi('source/exclude', { id, excluded: !s.excluded });
          d.close();
          loadMemory();
        } catch (err) {
          toast(err.message);
        }
      };
      d.querySelector('[data-origin]')?.addEventListener('click', async () => {
        d.close();
        if(window.rcProjectSpaces?.enabled()){d.close();await window.rcProjectSpaces.openConversation(s.projectId,s.sessionId);return;}
        await engine.select(s.projectId, s.sessionId);
        open();
      });
    } catch (err) {
      d.querySelector('[data-source-body]').textContent = err.message;
    }
  }
  function linkMemory(entry, after) {
    const d = workspaceDialog(
      'Link memory',
      `<form class="workspace-form"><label>Find a memory<input name="query" type="search" placeholder="Search by title or content"></label><label>Memory<select name="target" required></select></label><label>Relationship<select name="kind"><option value="related">Related</option><option value="supports">Supports</option><option value="contradicts">Contradicts</option><option value="depends_on">Depends on</option></select></label><p role="alert"></p><footer><button class="cr-primary">Link memory</button></footer></form>`,
    );
    const f = d.querySelector('form');
    let request = 0;
    async function search() {
      const seq = ++request;
      try {
        const data = await memoryRequestApi('search?query=' + encodeURIComponent(f.elements.query.value));
        if (seq === request && d.open)
          f.elements.target.innerHTML = data.items
            .filter((e) => e.id !== entry.id)
            .map((e) => `<option value="${esc(e.id)}">${esc(e.title)}</option>`)
            .join('');
      } catch (err) {
        f.querySelector('[role=alert]').textContent = err.message;
      }
    }
    f.elements.query.oninput = search;
    search();
    f.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await memoryRequestApi('link', {
          from: entry.id,
          to: f.elements.target.value,
          kind: f.elements.kind.value,
        });
        d.close();
        after();
      } catch (err) {
        f.querySelector('[role=alert]').textContent = err.message;
      }
    };
  }
  function mergeMemories(entries) {
    const first = entries[0],
      d = workspaceDialog(
        'Merge memories',
        `<form class="workspace-form"><p class="cr-note">Keep “${esc(first.title)}” and supersede ${entries.length - 1} other entries. Sharing and providers must match. The merged memory returns to review.</p><label>Merged knowledge<textarea name="content" rows="10" required>${esc(entries.map((e) => e.content).join('\n\n'))}</textarea></label><p role="alert"></p><footer><button class="cr-primary">Merge as proposal</button></footer></form>`,
      );
    d.querySelector('form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await memoryRequestApi('merge', {
          id: first.id,
          revision: first.revision,
          others: entries.slice(1).map(({ id, revision }) => ({ id, revision })),
          content: e.target.elements.content.value,
        });
        d.close();
        loadMemory();
      } catch (err) {
        d.querySelector('[role=alert]').textContent = err.message;
      }
    };
  }
  // ---- Import memories: the work runs as a job on the gateway; this only
  // starts it and follows it, so closing the dialog changes nothing.
  let importFollowing = '', // the job id being followed
    importTimer = 0,
    importView = null; // the open dialog: {show(job), lost(message), note(text)}
  const importLost = 'The gateway restarted. Run the import again; finished items are skipped.';
  const memoryPageOpen = () => !$('crMemory').hidden && !!$('crMemory').offsetParent;
  const plural = (n, one, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;
  function importResult(job) {
    const t = job.totals,
      parts = [];
    if (job.mode === 'share') {
      parts.push(t.shared ? `${plural(t.shared, 'memory', 'memories')} shared` : 'No new memories to share');
      if (t.alreadyThere) parts.push(`${t.alreadyThere.toLocaleString()} already there`);
      if (t.stoppedEarlier) parts.push(`${t.stoppedEarlier.toLocaleString()} left out because you stopped sharing ${t.stoppedEarlier === 1 ? 'it' : 'them'} before`);
      if (t.heldBack) parts.push(`${t.heldBack.toLocaleString()} not shared: ${t.heldBack === 1 ? 'it looks like it contains' : 'they look like they contain'} a password`);
    } else {
      if (t.filesImported) parts.push(`${plural(t.filesImported, 'memory', 'memories')} added from Claude memory files`);
      parts.push(t.sourcesNew ? plural(t.sourcesNew, 'new source') : 'No new sources');
      if (t.sourcesUpdated) parts.push(`${t.sourcesUpdated.toLocaleString()} updated`);
      if (t.unchanged) parts.push(`${t.unchanged.toLocaleString()} already there`);
    }
    if (t.filesForReview) {
      const one = t.filesForReview === 1, n = t.filesWithCredentials;
      parts.push(`${plural(t.filesForReview, 'file needs', 'files need')} your review` + (!n ? '' : n === t.filesForReview ? (one ? ': it looks like it contains a password' : ': they look like they contain passwords') : `: ${n} of them ${n === 1 ? 'looks like it contains a password' : 'look like they contain passwords'}`));
    }
    return parts.join(', ') + '.';
  }
  async function followImport() {
    clearTimeout(importTimer);
    const id = importFollowing;
    if (!id) return;
    let wait = 1000;
    try {
      const { jobs } = await memoryRequestApi('import-jobs'),
        job = jobs.find((j) => j.id === id);
      if (id !== importFollowing) return;
      if (!job) {
        importFollowing = '';
        if (importView) importView.lost(importLost);
        else toast(importLost);
        return;
      }
      importView?.show(job);
      if (job.status !== 'running') {
        importFollowing = '';
        if (!importView) toast(job.status === 'done' ? importResult(job) : job.status === 'cancelled' ? 'Import cancelled.' : 'The import stopped: ' + (job.errors.at(-1) || 'unknown error'));
        if (memoryPageOpen()) loadMemory();
        return;
      }
    } catch {
      // A deploy or a slow answer: the job may well be running still.
      importView?.note('Waiting for the gateway to answer…');
      wait = 3000;
    }
    // Followed while someone can see it; opening the dialog picks it up again.
    if (importView || memoryPageOpen()) importTimer = setTimeout(followImport, wait);
  }
  /** Review what an import left as proposals. They belong to the Project they came
   *  from, so the Inbox opens for the whole workspace. */
  async function openMemoryInbox() {
    try {
      if (window.rcWorkspace?.ready()) await window.rcWorkspace.navigate('/memory');
      else showSection('memory');
      $('memoryProject').value = '';
      memoryConversations();
      document.querySelector('[data-memory-tab=inbox]').click();
    } catch (err) {
      toast(err.message);
    }
  }
  async function importMemorySources() {
    if (importView) return;
    importView = { show() {}, lost() {}, note() {} }; // a second click while the first one asks
    // A job may be running already (another tab, or this dialog closed earlier).
    let job,
      lost = false;
    try {
      const { running, jobs } = await Promise.race([memoryRequestApi('import-jobs'), new Promise((_, no) => setTimeout(no, 3000))]);
      job = running || jobs.find((j) => j.id === importFollowing);
      lost = !job && !!importFollowing;
      if (lost) importFollowing = '';
    } catch {}
    const spaces = memorySpaces().filter((p) => !p.archivedAt),
      works = engine.state().projects.filter((p) => !p.archivedAt),
      choices = spaces.length ? spaces : works,
      here = $('memoryProject').value,
      into = here && !choices.some((p) => p.id === here) ? [...works.filter((p) => p.id === here), ...choices] : choices;
    const d = workspaceDialog(
      'Import memories',
      `<form class="workspace-form" novalidate>
        <div class="mi-choose">
          <label>Into<select name="to">${here ? '' : '<option value="">Choose a Project</option>'}${into.map((p) => `<option value="${esc(p.id)}" ${p.id === here ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
          <fieldset class="mi-mode"><legend>What to import</legend>
            <label><input type="radio" name="mode" value="share" checked><span>From other projects</span></label>
            <label><input type="radio" name="mode" value="own"><span>This project’s own history</span></label>
          </fieldset>
          <div class="mi-panes">
            <div data-pane="share">
              <label class="cr-search mi-search">${ic('search')}<input type="search" name="find" placeholder="Find a project" aria-label="Find a project"></label>
              <div class="mi-list" role="group" aria-label="Projects to import from"></div>
              <label class="workspace-check"><input name="files" type="checkbox" checked>Also import their Claude memory files</label>
              <p class="cr-note">The memories stay in their own Project. This one can read them, and you can stop sharing any of them later.</p>
            </div>
            <div data-pane="own">
              <label class="workspace-check"><input name="conversations" type="checkbox" checked><span>Recent user and assistant messages<small>The latest 150 of each conversation, saved as sources.</small></span></label>
              <label class="workspace-check"><input name="legacy" type="checkbox" checked><span>Claude memory files<small>Notes Claude kept in the project folder. New ones become memories.</small></span></label>
              <label class="workspace-check"><input name="artifacts" type="checkbox" checked><span>Screenshots, previews, files and test summaries<small>Their titles, links and text, saved as sources.</small></span></label>
              <p class="cr-note">You can run this again at any time. Only what is new or changed is added.</p>
            </div>
          </div>
        </div>
        <div class="mi-run" hidden>
          <p class="mi-route"></p>
          <p class="mi-step" role="status" tabindex="-1"></p>
          <div class="mi-meter"><progress max="1" aria-label="Import progress"></progress><span class="mi-count"></span></div>
          <ul class="mi-errors" aria-label="Problems"></ul>
          <p class="cr-note mi-hint"></p>
        </div>
        <p role="alert"></p>
        <footer><button type="button" class="cr-secondary" data-second hidden></button><button class="cr-primary" data-main>Import</button></footer>
      </form>`,
    );
    d.classList.add('memory-import-dialog');
    const f = d.querySelector('form'),
      q = (s) => d.querySelector(s),
      el = f.elements,
      alert = q('[role=alert]'),
      main = q('[data-main]'),
      second = q('[data-second]'),
      picked = new Set();
    let current = null,
      state = 'choose';
    const say = (node, text) => { if (node.textContent !== text) node.textContent = text; };
    const nameOf = (id) => memoryProjectName(id);
    function rows() {
      const to = el.to.value, find = el.find.value.trim().toLowerCase();
      picked.delete(to);
      const list = choices.filter((p) => p.id !== to && p.name.toLowerCase().includes(find));
      q('.mi-list').innerHTML = list.map((p) => `<label class="workspace-check"><input type="checkbox" value="${esc(p.id)}" ${picked.has(p.id) ? 'checked' : ''}><span>${esc(p.name)}</span></label>`).join('') || `<p class="cr-note">${find ? 'No project matches.' : 'There is no other project yet.'}</p>`;
    }
    function mode() {
      d.querySelectorAll('[data-pane]').forEach((x) => { x.inert = x.dataset.pane !== el.mode.value; });
      alert.textContent = '';
    }
    function choose() {
      state = 'choose';
      current = null;
      q('.mi-choose').hidden = false;
      q('.mi-run').hidden = second.hidden = true;
      main.hidden = main.disabled = false;
      main.textContent = 'Import';
      main.className = 'cr-primary';
      rows();
    }
    function show(next) {
      const first = state !== 'run' && state !== 'end',
        ended = next.status !== 'running',
        hadFocus = d.contains(document.activeElement) || document.activeElement === document.body;
      current = next;
      if (first) {
        q('.mi-choose').hidden = true;
        q('.mi-run').hidden = false;
        alert.textContent = '';
      }
      say(q('.mi-route'), next.mode === 'own' ? nameOf(next.to) : `${next.from.map(nameOf).join(', ')} → ${nameOf(next.to)}`);
      const p = q('progress');
      if (ended && next.status === 'done') { p.max = 1; p.value = 1; }
      else if (next.total) { p.max = next.total; p.value = next.done; }
      else if (ended) { p.max = 1; p.value = 0; }
      say(q('.mi-count'), next.total ? `${next.done.toLocaleString()} of ${next.total.toLocaleString()}` : '');
      say(q('.mi-step'), !ended ? next.step
        : next.status === 'done' ? importResult(next)
        : next.status === 'cancelled' ? 'Import cancelled. ' + importResult(next) + ' Run it again to do the rest.'
        : 'The import stopped before it finished. Run it again; finished items are skipped.');
      const errors = next.errors.slice(0, 5);
      if (q('.mi-errors').childElementCount !== errors.length || ended) q('.mi-errors').replaceChildren(...errors.map((text) => { const li = document.createElement('li'); li.textContent = text; return li; }), ...(next.errors.length > 5 ? [Object.assign(document.createElement('li'), { textContent: `and ${next.errors.length - 5} more` })] : []));
      say(q('.mi-hint'), !ended ? 'You can close this. The import goes on, and opening it again shows where it is.'
        : next.truncated ? 'Only the latest 150 messages of a long conversation are read. The rest stays in the conversation.' : '');
      const review = ended && next.totals.filesForReview > 0;
      second.hidden = !ended;
      if (ended) {
        second.textContent = review ? 'Open the Inbox' : 'Import more';
        second.dataset.action = review ? 'inbox' : 'more';
      }
      main.disabled = !ended && next.step === 'Stopping…';
      main.className = ended ? 'cr-primary' : 'cr-secondary';
      say(main, ended ? 'Done' : main.disabled ? 'Stopping…' : 'Cancel');
      const was = state;
      state = ended ? 'end' : 'run';
      if (hadFocus && (first || (ended && was !== 'end'))) (ended ? main : q('.mi-step')).focus({ preventScroll: true });
    }
    importView = {
      show,
      note: (text) => say(q('.mi-step'), text),
      lost: (text) => { choose(); alert.textContent = text; },
    };
    d.addEventListener('close', () => { importView = null; });
    el.to.onchange = rows;
    el.find.oninput = rows;
    el.find.onkeydown = (e) => { if (e.key === 'Enter') e.preventDefault(); };
    q('.mi-list').onchange = (e) => { if (e.target.checked) picked.add(e.target.value); else picked.delete(e.target.value); alert.textContent = ''; };
    el.mode.forEach((x) => (x.onchange = mode));
    second.onclick = () => {
      if (second.dataset.action === 'inbox') { d.close(); openMemoryInbox(); } else { choose(); el.to.focus(); }
    };
    f.onsubmit = async (e) => {
      e.preventDefault();
      if (state === 'end') { d.close(); return; }
      if (state === 'run') {
        main.disabled = true;
        main.textContent = 'Stopping…';
        try { show(await memoryRequestApi('import-jobs/cancel', { id: current.id })); } catch (err) { main.disabled = false; main.textContent = 'Cancel'; alert.textContent = err.message; }
        return;
      }
      const own = el.mode.value === 'own',
        to = el.to.value;
      alert.textContent = '';
      if (!to) { alert.textContent = 'Choose the Project to import into.'; el.to.focus(); return; }
      if (!own && !picked.size) { alert.textContent = 'Choose at least one project to import from.'; q('.mi-list input')?.focus(); return; }
      const body = own
        ? { to, from: [to], memoryFiles: el.legacy.checked, conversations: el.conversations.checked, artifacts: el.artifacts.checked }
        : { to, from: [...picked], memoryFiles: el.files.checked, conversations: false, artifacts: false };
      if (own && !body.memoryFiles && !body.conversations && !body.artifacts) { alert.textContent = 'Choose what to import.'; return; }
      main.disabled = true;
      main.textContent = 'Starting…';
      try {
        const started = await memoryRequestApi('import-jobs', body);
        importFollowing = started.id;
        if (d.open) show(started);
        followImport();
      } catch (err) {
        // Someone else's import is running: show that one.
        const running = await memoryRequestApi('import-jobs').then((x) => x.running, () => null);
        if (running) { importFollowing = running.id; if (d.open) show(running); followImport(); }
        else { main.disabled = false; main.textContent = 'Import'; }
        alert.textContent = err.message;
      }
    };
    mode();
    choose();
    if (job) {
      importFollowing = job.status === 'running' ? job.id : '';
      show(job);
      if (importFollowing) importTimer = setTimeout(followImport, 1000);
      else if (memoryPageOpen()) loadMemory();
    } else if (lost) importView.lost(importLost);
  }
  function memoryDocument() {
    const d = workspaceDialog(
      'Add a document',
      `<form class="workspace-form"><label>Title<input name="title" required maxlength="300"></label><label>Project<select name="projectId">${memoryOptions(engine.state().projectId, false)}</select></label><label>Source link or reference<input name="reference" placeholder="Optional URL or document reference"></label><label>Document text<textarea name="content" required rows="10" maxlength="200000"></textarea></label><p role="alert"></p><footer><button class="cr-primary">Save source</button></footer></form>`,
    );
    d.querySelector('form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const result = await memoryRequestApi('document', Object.fromEntries(new FormData(e.target)));
        d.close();
        showMemorySource(result.source.id);
        loadMemory();
      } catch (err) {
        d.querySelector('[role=alert]').textContent = err.message;
      }
    };
  }
  async function exportMemory() {
    try {
      const data = await memoryRequestApi('export'),
        url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })),
        a = document.createElement('a');
      a.href = url;
      a.download = 'x056-memory-' + new Date().toISOString().slice(0, 10) + '.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err) {
      toast(err.message);
    }
  }
  function importMemoryPackage() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.onchange = async () => {
      try {
        const file = input.files[0];
        if (!file) return;
        if (file.size > 50 * 1024 * 1024) throw new Error('Choose an export smaller than 50 MB');
        const result = await memoryRequestApi('import', JSON.parse(await file.text()));
        const d = workspaceDialog(
          'Memory imported',
          `<p>${result.created} proposals created. ${result.skipped} existing or retired entries skipped.</p>${result.errors.length ? `<div class="memory-content">${esc(result.errors.join('\n'))}</div>` : ''}<p class="cr-note">Review imported knowledge before confirming it for use.</p>`,
        );
        loadMemory();
      } catch (err) {
        toast(err.message);
      }
    };
    input.click();
  }
  const memoryBudgets=[['small','Small · about 1,200 tokens, 6 memories',1200,6],['normal','Normal · about 2,400 tokens, 12 memories',2400,12],['large','Large · about 4,800 tokens, 24 memories',4800,24]];
  async function renderMemorySettingsPage() {
    const host=$('memorySettingsBody');if(!host)return;
    try {
      const s=await memoryRequestApi('settings');if(!$('memorySettingsBody'))return;
      const budget=memoryBudgets.find(([,,t])=>t===s.maxTokens)?.[0]||(s.maxTokens<2400?'small':s.maxTokens>2400?'large':'normal');
      const spaces=memorySpaces(),executions=engine.state().projects.filter(p=>p.kind!=='chat'||!window.rcProjectSpaces?.enabled());
      host.innerHTML=`<div class="setting-row"><label for="memoryOn"><strong>Use memory in new turns</strong><small>Confirmed memories that match the prompt are added to the context.</small></label><input type="checkbox" role="switch" class="setting-switch" id="memoryOn" ${s.enabled?'checked':''}></div><div class="setting-row"><label for="memoryCapture"><strong>Save turn excerpts as sources</strong><small>Keeps the original text a memory came from, so it can be reviewed later.</small></label><input type="checkbox" role="switch" class="setting-switch" id="memoryCapture" ${s.autoCapture?'checked':''}></div><div class="setting-row"><label for="memoryAutomation"><strong>Memory automation</strong><small>Automatic management lets agents save, confirm, edit and move memories they own to trash. Shared access stays read-only; version history remains available.</small></label><select id="memoryAutomation">${[['review','Review all'],['conversation','Save new conversation notes'],['automatic','Automatically manage memory']].map(([v,l])=>`<option value="${v}" ${v===(s.autoManage?'automatic':s.autoApproveConversationNotes?'conversation':'review')?'selected':''}>${l}</option>`).join('')}</select></div><div class="setting-row"><label for="memoryBudget"><strong>How much to include</strong><small>The most a single turn will carry.</small></label><select id="memoryBudget">${memoryBudgets.map(([v,l])=>`<option value="${v}" ${v===budget?'selected':''}>${l}</option>`).join('')}</select></div><h3>Leave out</h3><p>Memory is never read from or written to anything switched on here.</p><div class="memory-exclusions">${spaces.map(p=>`<label class="memory-switch"><input type="checkbox" role="switch" class="setting-switch" data-exclude-space="${esc(p.id)}" ${s.excludedSpaces?.includes(p.id)?'checked':''}><span>${esc(p.name)}<small>Project</small></span></label>`).join('')}${executions.map(p=>`<label class="memory-switch"><input type="checkbox" role="switch" class="setting-switch" data-exclude-project="${esc(p.id)}" ${s.excludedProjects.includes(p.id)?'checked':''}><span>${esc(p.name)}<small>${p.kind==='chat'?'Chat':'Work'}</small></span></label>`).join('')||'<p class="cr-note">Nothing to leave out yet.</p>'}</div><p id="memorySettingsStatus" role="status" class="cr-note"></p>`;
      const save=async()=>{
        const [,,maxTokens,maxEntries]=memoryBudgets.find(([v])=>v===$('memoryBudget').value)||memoryBudgets[1];
        try{await memoryRequestApi('settings',{enabled:$('memoryOn').checked,autoCapture:$('memoryCapture').checked,autoManage:$('memoryAutomation').value==='automatic',autoApproveConversationNotes:$('memoryAutomation').value==='conversation',crossProject:s.crossProject,maxTokens,maxEntries,providers:s.providers?.length?s.providers:['claude','codex'],excludedProjects:[...host.querySelectorAll('[data-exclude-project]:checked')].map(x=>x.dataset.excludeProject),excludedSpaces:[...host.querySelectorAll('[data-exclude-space]:checked')].map(x=>x.dataset.excludeSpace)});$('memorySettingsStatus').textContent='Saved.';setTimeout(()=>{if($('memorySettingsStatus'))$('memorySettingsStatus').textContent='';},1500);if(section==='memory')loadMemory();}
        catch(err){$('memorySettingsStatus').textContent=err.message;}
      };
      host.querySelectorAll('input,select').forEach(el=>el.onchange=save);
    } catch(err){host.textContent=err.message;}
  }

  const memoryFileBase=id=>engine.state().projects.find(p=>p.id===id)?.kind==='chat'?'/api/chats/'+encodeURIComponent(id)+'/files':'/api/project-spaces/'+encodeURIComponent(id)+'/files';
  const memoryLocator=loc=>[loc.heading,loc.kind==='page'?'Page '+loc.page:loc.kind==='table-cell'?'Table '+loc.table+', row '+loc.row+', cell '+loc.cell:loc.kind==='paragraph'?'Paragraph '+loc.paragraph:'Lines '+loc.startLine+(loc.endLine&&loc.endLine!==loc.startLine?'–'+loc.endLine:'')].filter(Boolean).join(' · ');
  const sourceState=state=>({needs_ocr:'Needs OCR',processing:'Processing',partial:'Partial coverage',cancelled:'Cancelled'}[state]||state.charAt(0).toUpperCase()+state.slice(1));
  async function memoryFilePicker(upload=false,initial){
    const ownerId=initial?.ownerId||$('memoryProject').value||engine.state().projectId;
    const d=workspaceDialog(upload?'Upload to memory':'Add a saved version to memory',`<form class="workspace-form"><label>Memory bank<select name="owner" ${initial?'disabled':''}>${memoryOptions(ownerId,false)}</select></label><p class="cr-note">DOCX, text PDF, Markdown, and text become cited reference sources. Original files stay in Files. Uploaded statements remain reference material until you review a memory proposal.</p>${upload?'<label>Files<input type="file" name="uploads" multiple required></label>':'<div data-saved class="workspace-form">Loading…</div>'}<p role="status"></p><p role="alert"></p><footer><button type="button" class="cr-secondary" data-cancel>Cancel</button><button class="cr-primary">${upload?'Upload and index':'Add to memory'}</button></footer></form>`);
    d.classList.add('memory-file-dialog');const f=d.querySelector('form'),operationId=crypto.randomUUID(),abort=new AbortController();let saved=[],fileLoad=0;
    const load=async()=>{if(upload)return;const serial=++fileLoad,button=f.querySelector('.cr-primary');button.disabled=true;f.querySelector('[role=alert]').textContent='';try{const files=initial?[initial.file]:(await workspaceRequest(memoryFileBase(f.elements.owner.value).slice(5))).files.filter(file=>!file.removed);if(!d.open||serial!==fileLoad)return;saved=files;if(!saved.length){d.querySelector('[data-saved]').innerHTML='<p class="cr-note">No saved files in this memory bank. Upload a file or choose another bank.</p>';return;}d.querySelector('[data-saved]').innerHTML=`<label>Saved file<select name="file">${saved.map(file=>`<option value="${esc(file.id)}">${esc(file.name)}</option>`).join('')}</select></label><label>Version<select name="version"></select></label>`;const versions=()=>{const file=saved.find(file=>file.id===f.elements.file.value);f.elements.version.innerHTML=[...(file?.versions||[])].reverse().map(v=>`<option value="${esc(v.id)}" ${v.id===initial?.versionId?'selected':''}>${esc(new Date(v.createdAt).toLocaleString())} · ${v.id===file.latestVersionId?'Latest':'Earlier'}</option>`).join('');};f.elements.file.onchange=versions;versions();button.disabled=!f.elements.version.value;}catch(e){if(serial===fileLoad)f.querySelector('[role=alert]').textContent=e.message;}};
    f.elements.owner.onchange=load;f.querySelector('[data-cancel]').onclick=()=>d.close();d.addEventListener('close',()=>abort.abort());
    f.onsubmit=async e=>{e.preventDefault();const button=f.querySelector('.cr-primary');button.disabled=true;f.querySelector('[role=alert]').textContent='';try{const id=f.elements.owner.value,owner={kind:id.startsWith('space_')?'space':'execution',id};let selections;
      if(upload){const input=[...f.elements.uploads.files];if(!input.length||input.length>20||input.some(file=>file.size>50*1024*1024)||input.reduce((n,file)=>n+file.size,0)>200*1024*1024)throw new Error('Choose up to 20 files, 50 MiB each and 200 MiB total.');const body=new FormData();input.forEach(file=>body.append('files',file));f.querySelector('[role=status]').textContent='Saving original files…';const response=await engine.api(memoryFileBase(id),{method:'POST',headers:{'x-upload-id':operationId},body,signal:abort.signal});const result=await response.json();if(!response.ok)throw new Error(result.message||'Upload failed');selections=result.files.map(file=>({fileId:file.id,versionId:file.latestVersionId,ownerId:id}));}
      else selections=[{fileId:f.elements.file.value,versionId:f.elements.version.value,ownerId:id}];
      f.querySelector('[role=status]').textContent='Queueing document extraction…';for(const [index,file] of selections.entries())await memoryRequestApi('documents',{operationId:operationId+'-'+index,owner,file});d.close();toast('Original files saved. Extraction is queued.');memoryTab='sources';$('memoryProject').innerHTML=memoryOptions(id);$('memoryProject').value=id;loadMemory();
    }catch(error){if(d.open)f.querySelector('[role=alert]').textContent=error.message;}finally{button.disabled=false;}};load();
  }
  async function loadMemoryDocuments(serial){
    try{const data=await memoryRequestApi('documents?'+memoryQuery()),query=$('memorySearch').value.trim(),hits=query?await memoryRequestApi('source/search?'+memoryQuery()+'&access=library&limit=20'):{items:[]};if(serial!==memoryRequest||memoryTab!=='sources')return;const jobs=data.items.filter(d=>d.excluded===$('memoryExcluded').checked&&(!query||d.title.toLowerCase().includes(query.toLowerCase())||hits.items.some(p=>p.sourceId===d.id)));
      $('memoryDocumentJobs').innerHTML=jobs.length?'<h2 class="rc-space-section-title">Document sources</h2>'+jobs.map(d=>`<article class="memory-row"><button class="memory-row-main" data-memory-document="${esc(d.id)}"><strong>${esc(d.title)}</strong><span class="memory-meta">${esc(sourceState(d.state))}${d.activeVersionId&&['queued','processing','failed','cancelled'].includes(d.state)?' · Previous version remains active':''} · ${esc(memoryProjectName(d.owner.id))}</span>${d.error?`<span class="memory-warning">${esc(d.error)}</span>`:''}</button></article>`).join(''):'';
      if(hits.items.length)$('memoryDocumentJobs').insertAdjacentHTML('beforeend','<h3>Matching passages</h3>'+hits.items.map(p=>`<button class="memory-row-main memory-source-search-hit" data-memory-document="${esc(p.sourceId)}"><strong>${esc(p.title)}</strong><span class="memory-meta">${esc(memoryLocator(p.locator))}</span><span>${esc(p.text.slice(0,350))}</span></button>`).join(''));
      if(!memoryRows.length)$('memoryItems').innerHTML=jobs.length||hits.items.length?'':memoryEmpty(memoryNoSources);
      $('memoryDocumentJobs').querySelectorAll('[data-memory-document]').forEach(b=>b.onclick=()=>showDocumentSource(b.dataset.memoryDocument));
      if(jobs.some(d=>['queued','processing'].includes(d.state)))setTimeout(()=>{if(serial===memoryRequest&&!$('crMemory').hidden)loadMemoryDocuments(serial);},900);
    }catch(e){if(serial===memoryRequest)$('memoryDocumentJobs').textContent=e.message;}
  }
  async function showDocumentSource(id){
    const d=workspaceDialog('Document source','<div data-document>Loading…</div>');d.classList.add('memory-detail-dialog');let doc,job;
    async function load(){try{const data=await memoryRequestApi('documents/jobs?id='+encodeURIComponent(id));doc=data.document;job=data.jobs.find(j=>j.id===doc.jobId);if(!d.open)return;
      const active=doc.activeVersionId?await memoryRequestApi('source/read?'+new URLSearchParams({id,versionId:doc.activeVersionId,limit:5})):null;
      const files=(await workspaceRequest(memoryFileBase(doc.file.ownerId).slice(5))).files,file=files.find(f=>f.id===doc.file.fileId),newer=file?.latestVersionId!==doc.file.versionId;
      d.querySelector('h2').textContent=doc.title;d.querySelector('[data-document]').innerHTML=`<p><strong>${esc(sourceState(doc.state))}</strong> · ${esc(memoryProjectName(doc.owner.id))} · attempt ${job?.attempt||0}</p><p class="cr-note">${doc.activeVersionId?'The active source stays pinned to its saved file version.':'The file remains downloadable while extraction runs.'}</p>${doc.warnings.map(w=>`<p class="memory-warning">${esc(w)}</p>`).join('')}${doc.error?`<p role="alert">${esc(doc.error)}</p>`:''}<div class="workspace-actions"><button class="cr-secondary" data-original-file>Download original</button>${['queued','processing'].includes(doc.state)?'<button class="cr-secondary" data-cancel-job>Cancel extraction</button>':['failed','partial','unsupported','needs_ocr','cancelled'].includes(doc.state)?'<button class="cr-secondary" data-retry-job>Retry extraction</button>':''}${newer?'<button class="cr-primary" data-update-source>Update source</button>':''}<button class="cr-secondary" data-remove-source>${doc.excluded?'Restore source':'Remove source'}</button>${active?'<button class="cr-secondary" data-share-source>Share with Projects</button><button class="cr-secondary" data-use-source>Use in a conversation</button><button class="cr-secondary" data-propose-source>Create memory proposal</button>':''}</div><p class="cr-note">Removing a source disables retrieval and retains its file and citation history.</p>${active?'<h3>Cited passages</h3>'+active.items.map(p=>`<details><summary>${esc(memoryLocator(p.locator))}</summary><div class="memory-content">${esc(p.text)}</div></details>`).join('')+`<p class="cr-note">Showing ${active.items.length} of ${active.total} passages. Search Memory for other sections.</p>`:''}<p role="status"></p>`;
      const host=d.querySelector('[data-document]'),run=fn=>async()=>{try{await fn();await load();loadMemory();}catch(e){host.querySelector('[role=status]').textContent=e.message;}};
      host.querySelector('[data-original-file]').onclick=run(async()=>{const response=await engine.api(memoryFileBase(doc.file.ownerId)+'/'+doc.file.fileId+'/versions/'+doc.file.versionId+'/download');if(!response.ok)throw new Error('File unavailable');const url=URL.createObjectURL(await response.blob()),a=document.createElement('a');a.href=url;a.download=doc.title;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);});
      if(host.querySelector('[data-cancel-job]'))host.querySelector('[data-cancel-job]').onclick=run(()=>memoryRequestApi('documents/cancel',{operationId:crypto.randomUUID(),sourceId:doc.id,expectedRevision:doc.revision}));
      const update=versionId=>memoryRequestApi('documents',{operationId:crypto.randomUUID(),sourceId:doc.id,expectedRevision:doc.revision,owner:doc.owner,file:{...doc.file,versionId}});
      if(host.querySelector('[data-retry-job]'))host.querySelector('[data-retry-job]').onclick=run(()=>update(doc.file.versionId));if(host.querySelector('[data-update-source]'))host.querySelector('[data-update-source]').onclick=run(()=>update(file.latestVersionId));
      host.querySelector('[data-remove-source]').onclick=run(()=>memoryRequestApi('documents/exclude',{id:doc.id,excluded:!doc.excluded}));
      if(active){host.querySelector('[data-share-source]').onclick=()=>shareMemory({kind:'source',id:doc.id,version:doc.activeVersionId,title:doc.title,owner:memoryOwner(doc.owner.id)});host.querySelector('[data-use-source]').onclick=()=>referenceMemory(undefined,{kind:'source',id:doc.id,version:doc.activeVersionId});host.querySelector('[data-propose-source]').onclick=run(async()=>{const result=await memoryRequestApi('source/promote',{id:doc.id});editMemory(result.entry);});}
      if(['queued','processing'].includes(doc.state))setTimeout(()=>{if(d.open)load();},900);
    }catch(e){if(d.open)d.querySelector('[data-document]').textContent=e.message;}}load();
  }
  async function shareMemory(subject){
    const d=workspaceDialog('Share memory',`<form class="workspace-form"><p><strong>${esc(subject.title)}</strong> · ${esc(memoryProjectName(subject.owner.spaceId||subject.owner.projectId))} · version ${esc(subject.version)}</p><p class="cr-note">Share cited reading. Files and repository editing keep their separate permissions. Revoking access blocks future reads; context already sent to a provider cannot be recalled.</p><div data-grants>Loading…</div><label>Recipient<select name="recipient" required><option value="">Choose a recipient</option>${memoryOptions('',false)}</select></label><p role="alert"></p><footer><button class="cr-primary">Share</button></footer></form>`);
    d.classList.add('memory-share-dialog');const f=d.querySelector('form');for(const option of [...f.elements.recipient.options])if(option.value===(subject.owner.spaceId||subject.owner.projectId))option.remove();let grants=[];
    async function load(){try{grants=await memoryRequestApi('grants?'+new URLSearchParams({kind:subject.kind,id:subject.id}));if(!d.open)return;d.querySelector('[data-grants]').innerHTML=grants.filter(g=>g.active).map(g=>`<div class="memory-context-item"><span>${esc(memoryProjectName(g.recipient.id))} · read · v${g.revision}</span><button type="button" class="cr-secondary" data-revoke="${esc(g.id)}">Revoke</button></div>`).join('')||'<p class="cr-note">No active grants.</p>';d.querySelectorAll('[data-revoke]').forEach(b=>b.onclick=()=>save(grants.find(g=>g.id===b.dataset.revoke).recipient,false));}catch(e){f.querySelector('[role=alert]').textContent=e.message;}}
    async function save(recipient,active){try{const old=grants.find(g=>g.recipient.kind===recipient.kind&&g.recipient.id===recipient.id);await memoryRequestApi('grants',{operationId:crypto.randomUUID(),subject:{kind:subject.kind,id:subject.id},expectedVersion:subject.version,recipient,expectedRevision:old?.revision||0,active});await load();}catch(e){f.querySelector('[role=alert]').textContent=e.message;}}
    f.onsubmit=e=>{e.preventDefault();const id=f.elements.recipient.value;save({kind:id.startsWith('space_')?'space':'execution',id},true);};load();
  }
  async function referenceMemory(target,initial,after=()=>{}){
    const current=target||engine.state();
    const d=workspaceDialog('Memory for the next message',`<div class="workspace-form"><label>Conversation<select data-target>${conversationOptions(current.projectId+'::'+current.sessionId)}</select></label><p class="cr-note">Selections pin an exact revision to the next message, including its queue and account retries. Changing selections or grants requires review before resending.</p><div data-selected></div><label>Search other Projects<input type="search" data-query placeholder="Search notes and sources"></label><div data-results></div><label class="workspace-check"><input type="checkbox" data-read>Allow reading the selected reference for this turn</label><label class="workspace-check"><input type="checkbox" data-cross>Allow this reference when automatic cross-project retrieval is off</label><p role="alert"></p><footer><button class="cr-secondary" data-done>Done</button></footer></div>`);
    d.classList.add('memory-reference-dialog');
    let refs, results=[], searchSerial=0, targetSerial=0, saving=false;
    const selected=()=>{
      const [projectId,sessionId]=d.querySelector('[data-target]').value.split('::');
      return {projectId,sessionId,requestId:current.requestId&&projectId===current.projectId&&sessionId===current.sessionId?current.requestId:engine.memoryDraftRequest(projectId,sessionId)};
    };
    const sameTarget=(a,b)=>a&&b&&['projectId','sessionId','requestId'].every(key=>a[key]===b[key]);
    const error=e=>{if(d.open)d.querySelector('[role=alert]').textContent=e.message;};
    const buttons=()=>{
      d.querySelector('[data-target]').disabled=saving;
      d.querySelector('[data-done]').disabled=saving;
      d.querySelectorAll('[data-use],[data-remove]').forEach(b=>b.disabled=saving||!sameTarget(refs,selected()));
    };
    async function save(selections){
      const who=selected();if(saving||!sameTarget(refs,who))return;
      saving=true;buttons();d.querySelector('[role=alert]').textContent='';
      try{await memoryRequestApi('references',{...who,operationId:crypto.randomUUID(),expectedRevision:refs.revision,selections});await load();after();}
      catch(e){error(e);}finally{saving=false;if(d.open)buttons();}
    }
    async function load(){
      const seq=++targetSerial,who=selected();refs=undefined;buttons();
      d.querySelector('[data-selected]').textContent='Loading references…';
      d.querySelector('[role=alert]').textContent='';
      if(!who.projectId||!who.sessionId){d.querySelector('[data-selected]').textContent='Create a conversation before selecting references.';return;}
      try{
        const loaded=await memoryRequestApi('references?'+new URLSearchParams(who));
        const rows=await Promise.all(loaded.selections.map(async r=>{
          let title=r.id;try{const item=await memoryRequestApi((r.kind==='entry'?'entry':'source')+'?id='+encodeURIComponent(r.id));title=(item.entry||item).title;}catch{}
          return `<div class="memory-context-item"><span>${esc(title)} · ${esc(r.kind)} · v${esc(r.version)}</span><button class="cr-icon" data-remove="${esc(r.id)}" aria-label="Remove reference">${ic('x')}</button></div>`;
        }));
        if(!d.open||seq!==targetSerial||!sameTarget(who,selected()))return;
        refs=loaded;d.querySelector('[data-selected]').innerHTML='<h3>Selected references</h3>'+(rows.join('')||'<p class="cr-note">No selected references.</p>');
        d.querySelectorAll('[data-remove]').forEach(b=>b.onclick=()=>save(refs.selections.filter(r=>r.id!==b.dataset.remove)));buttons();
      }catch(e){if(seq===targetSerial)error(e);}
    }
    async function search(){
      const seq=++searchSerial;
      try{
        const query=d.querySelector('[data-query]').value;
        const [notes,sources,passages]=await Promise.all([memoryRequestApi('search?'+new URLSearchParams({query,status:'confirmed',limit:30})),memoryRequestApi('sources?'+new URLSearchParams({query,limit:30})),memoryRequestApi('source/search?'+new URLSearchParams({query,limit:30,access:'library'}))]);
        if(seq!==searchSerial||!d.open)return;
        results=[...notes.items.map(e=>({kind:'entry',id:e.id,version:String(e.revision),title:e.title,owner:e.spaceId||e.projectId})),...sources.items.map(s=>({kind:'source',id:s.id,version:s.versionId||s.hash,title:s.title,owner:s.spaceId||s.projectId})),...passages.items.filter(p=>!sources.items.some(s=>s.id===p.sourceId)).filter((p,i,rows)=>rows.findIndex(r=>r.sourceId===p.sourceId)===i).map(p=>({kind:'source',id:p.sourceId,version:p.versionId,title:p.title,owner:p.owner.id}))];
        d.querySelector('[data-results]').innerHTML=results.map((r,i)=>`<div class="memory-context-item"><span>${esc(r.title)}<small>${esc(memoryProjectName(r.owner))} · ${esc(r.kind)}</small></span><button class="cr-secondary" data-use="${i}">Use</button></div>`).join('')||'<p>No matches.</p>';
        d.querySelectorAll('[data-use]').forEach(b=>b.onclick=()=>add(results[Number(b.dataset.use)]));buttons();
      }catch(e){if(seq===searchSerial)error(e);}
    }
    function add(r){if(!refs||refs.selections.some(x=>x.kind===r.kind&&x.id===r.id))return;save([...refs.selections,{kind:r.kind,id:r.id,version:r.version,allowReadForTurn:d.querySelector('[data-read]').checked,allowCrossProjectForTurn:d.querySelector('[data-cross]').checked}]);}
    d.querySelector('[data-query]').oninput=search;
    d.querySelector('[data-target]').onchange=()=>{d.querySelector('[data-read]').checked=d.querySelector('[data-cross]').checked=false;load();};
    d.querySelector('[data-done]').onclick=()=>{d.close();after();};
    await load();await search();
    if(initial){try{const found=await memoryRequestApi((initial.kind==='entry'?'entry':'source')+'?id='+encodeURIComponent(initial.id));if(!d.open)return;d.querySelector('[data-query]').value=(found.entry||found).title;await search();}catch(e){error(e);}}
  }

  async function showMemoryContext(target = engine.state()) {
    if (!target.sessionId) {
      toast('Open a conversation first.');
      return;
    }
    const d = workspaceDialog(
      'Conversation memory',
      `<div class="memory-context-controls"><label class="cr-search">${ic('search')}<input data-context-query type="search" aria-label="Preview context for a prompt" placeholder="Preview memory for a prompt" value="${esc(engine.promptText?.() || '')}"></label><button class="cr-secondary" data-turn-references>Search other Projects</button></div><div data-context-body>Loading…</div>`,
    );
    d.classList.add('memory-detail-dialog');
    d.querySelector('[data-turn-references]').onclick=()=>referenceMemory(target,undefined,load);
    let request = 0;
    async function load() {
      const seq = ++request;
      try {
        const query = d.querySelector('[data-context-query]').value,
          params = new URLSearchParams({ projectId: target.projectId, sessionId: target.sessionId, query,requestId:target.requestId||engine.memoryDraftRequest(target.projectId,target.sessionId) }),
          data = await memoryRequestApi('context?' + params),
          available = await memoryRequestApi(
            'search?' +
              params +
              '&status=confirmed&access=context&provider=' +
              encodeURIComponent(data.provider || target.provider || engine.state().provider || ''),
          );
        if (seq !== request || !d.open) return;
        const prefs = data.preferences,
          body = d.querySelector('[data-context-body]');
        const plural=(n,word)=>n+' '+word+(n===1?'':'s');
        const pinButton=(id,title,pinned)=>`<button class="cr-icon memory-pin" data-pin="${esc(id)}" aria-pressed="${pinned?'true':'false'}" aria-label="${pinned?'Unpin':'Always include'} ${esc(title)}" title="${pinned?'Stop always including this here':'Always include this here'}">${ic('pin')}</button>`;
        const row=(id,title,meta,pinned,included,offerPin)=>`<div class="memory-context-item"><button class="memory-row-main" data-memory-open="${esc(id)}"><strong>${esc(title)}</strong>${meta?`<small>${esc(meta)}</small>`:''}</button>${offerPin||pinned?pinButton(id,title,pinned):''}<label class="memory-switch"><span class="sr-only">Include ${esc(title)}</span><input type="checkbox" role="switch" class="setting-switch" data-allow="${esc(id)}" ${included?'checked':''}></label></div>`;
        const eligible=available.items.filter(e=>!data.items.some(i=>i.id===e.id));
        body.innerHTML = `<div class="memory-context-summary"><span>${plural(data.items.length,'note')}${(data.passages||[]).length?' · '+plural(data.passages.length,'passage'):''} · ~${data.estimatedTokens} of ${data.budget} tokens</span><label class="memory-switch"><span>Use memory here</span><input type="checkbox" role="switch" class="setting-switch" data-enabled ${prefs.enabled !== false ? 'checked' : ''}></label></div>${!data.enabled ? '<p class="cr-note">Retrieval is off for this conversation, project, provider, or slash command.</p>' : ''}<p class="cr-note">A preview of what the next turn will see. Pins still respect sharing, provider settings, and the token budget.</p><h3>In the next turn</h3>${data.items.map((i) => row(i.id,i.title,'v'+i.revision+' · '+i.reason,prefs.pinnedIds?.includes(i.id),true,false)).join('')}${memoryPassageRows(data.passages)}${!data.items.length&&!data.passages?.length?'<p class="cr-note">Nothing matches yet. Pin a memory below to always include it.</p>':''}${eligible.length?`<details><summary>Add another memory · ${eligible.length} available</summary>${eligible.map((e) => row(e.id,e.title,'',prefs.pinnedIds?.includes(e.id),!prefs.excludedIds?.includes(e.id),true)).join('')}</details>`:''}${data.skipped.length ? `<details><summary>${plural(data.skipped.length,'skipped memory').replace('memorys','memories')}</summary>${data.skipped.map((i) => `<p class="memory-meta">${esc(available.items.find((e) => e.id === i.id)?.title || i.id.slice(0, 8))} · ${esc(i.reason)}</p>`).join('')}</details>` : ''}<details><summary>Recent turns</summary>${memoryActivity(data.history.slice(0, 10))}</details>`;
        bindMemoryCitations(body);
        async function save(patch) {
          try {
            await memoryRequestApi('context/preferences', {
              projectId: target.projectId,
              sessionId: target.sessionId,
              preferences: patch,
            });
            load();
          } catch (err) {
            toast(err.message);
          }
        }
        body.querySelector('[data-enabled]').onchange = (e) => save({ enabled: e.target.checked });
        body.querySelectorAll('[data-pin]').forEach((b) => {
          b.onclick = () => {
            const on = b.getAttribute('aria-pressed') !== 'true';
            save({
              pinnedIds: on
                ? [...new Set([...(prefs.pinnedIds || []), b.dataset.pin])]
                : (prefs.pinnedIds || []).filter((id) => id !== b.dataset.pin),
            });
          };
        });
        body
          .querySelectorAll('[data-allow]')
          .forEach(
            (b) =>
              (b.onchange = () =>
                save({
                  excludedIds: b.checked
                    ? (prefs.excludedIds || []).filter((id) => id !== b.dataset.allow)
                    : [...new Set([...(prefs.excludedIds || []), b.dataset.allow])],
                })),
          );
        body
          .querySelectorAll('[data-memory-open]')
          .forEach((b) => (b.onclick = () => showMemoryEntry(b.dataset.memoryOpen)));
      } catch (err) {
        if (seq === request && d.open) d.querySelector('[data-context-body]').textContent = err.message;
      }
    }
    // The preview follows the prompt as it is typed, so there is no button to press.
    let previewTimer;
    d.querySelector('[data-context-query]').oninput = () => {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(load, 350);
    };
    d.querySelector('[data-context-query]').onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(previewTimer);
        load();
      }
    };
    d.addEventListener('close', () => clearTimeout(previewTimer));
    load();
  }
  async function saveArtifactMemory(item) {
    try {
      await memoryRequestApi('ingest', {
        projectId: item.projectId,
        sessionId: item.sessionId,
        conversations: false,
        legacy: false,
        artifacts: true,
      });
      const data = await memoryRequestApi(
          'sources?' +
            new URLSearchParams({
              projectId: item.projectId,
              sessionId: item.sessionId,
              query: item.title,
              limit: 200,
            }),
        ),
        source = data.items.find((s) => s.key === 'artifact:' + item.id);
      if (!source) throw new Error('The output source could not be imported.');
      const proposed = await memoryRequestApi('source/promote', { id: source.id });
      editMemory(proposed.entry);
    } catch (err) {
      toast(err.message);
    }
  }

  async function showTitleSettings() {
    const d = workspaceDialog('Conversation titles', '<div data-title-settings>Loading…</div>');
    d.classList.add('workspace-form-dialog');
    try {
      const settings = await workspaceRequest('conversation-titles/settings');
      if (!d.open) return;
      const modelSelect = (provider, label) => {
        const options = engine.defaultModelOptions(provider),
          value = settings.models[provider] || '';
        if (value && !options.some((x) => x.value === value)) options.push({ value, label: value });
        return `<label>${label}<select name="${provider}"><option value="">Provider default</option>${options
          .filter((x) => x.value)
          .map(
            (x) =>
              `<option value="${esc(x.value)}" ${x.value === value ? 'selected' : ''}>${esc(x.label)}</option>`,
          )
          .join('')}</select></label>`;
      };
      d.querySelector('[data-title-settings]').innerHTML =
        `<form class="workspace-form title-settings-form"><label class="workspace-check"><input type="checkbox" name="enabled" ${settings.enabled ? 'checked' : ''}>Automatically refine new conversation titles</label><p class="cr-note">A useful title is created instantly from the first message. AI can refine it after the first meaningful exchange. Manual renames stay protected.</p>${modelSelect('claude', 'Claude naming model')}${modelSelect('codex', 'ChatGPT naming model')}<p class="cr-note">AI refinements use idle account capacity and respect account locks and quota reserves. Chat messages take priority.</p><p role="alert"></p><footer><button type="button" class="cr-secondary" data-title-history>Review suggestions</button><button class="cr-primary">Save settings</button></footer></form>`;
      d.querySelector('[data-title-history]').onclick = () => {
        d.close();
        showTitleSuggestions();
      };
      const f = d.querySelector('form');
      f.onsubmit = async (e) => {
        e.preventDefault();
        const button = f.querySelector('.cr-primary');
        button.disabled = true;
        try {
          await workspaceRequest('conversation-titles/settings', {
            enabled: f.elements.enabled.checked,
            models: { claude: f.elements.claude.value, codex: f.elements.codex.value },
          });
          d.close();
          toast('Conversation title settings saved.');
        } catch (error) {
          f.querySelector('[role=alert]').textContent = error.message;
          button.disabled = false;
        }
      };
    } catch (error) {
      if (d.open) d.querySelector('[data-title-settings]').textContent = error.message;
    }
  }

  async function showTitleSuggestions(items) {
    const d = workspaceDialog(
      'Title suggestions',
      `<p class="cr-note">Review the new names before applying them. Closing this panel keeps pending suggestions.</p><div class="title-review-tools"><label class="cr-search">${ic('search')}<input type="search" data-title-search placeholder="Find a title or project" aria-label="Find title suggestions"></label><button class="cr-text-button" data-select-titles>Select ready</button></div><div class="title-suggestions" data-title-list>Loading…</div><p class="cr-note" role="status" data-title-status></p><footer class="title-review-footer"><div class="title-review-paging"><small data-title-count></small><button class="cr-icon" data-title-prev aria-label="Previous title suggestions">${ic('left')}</button><small data-title-page></small><button class="cr-icon" data-title-next aria-label="Next title suggestions">${ic('right')}</button></div><button class="cr-primary" data-apply-titles disabled>Apply selected</button></footer>`,
    );
    d.classList.add('title-review-dialog');
    let ids = null,
      rows = [],
      selected = new Set(),
      known = new Set(),
      signature = '',
      busy = false,
      timer,
      loading = false,
      pageIndex = 0;
    const labels = {
      waiting: 'Queued',
      generating: 'Generating',
      ready: 'Ready',
      applied: 'Applied',
      skipped: 'Skipped',
      failed: 'Could not generate',
      stale: 'Title changed',
      undone: 'Undone',
    };
    function updateCount() {
      const count = rows.filter((x) => x.status === 'ready' && selected.has(x.id)).length;
      d.querySelector('[data-title-count]').textContent = count + ' selected';
      const b = d.querySelector('[data-apply-titles]');
      b.disabled = busy || !count;
      b.textContent = busy ? 'Applying…' : count === 1 ? 'Apply title' : 'Apply ' + count + ' titles';
    }
    function render() {
      const query = d.querySelector('[data-title-search]').value.toLowerCase();
      const matches = rows.filter(
        (x) =>
          !query ||
          [x.before, x.title, engine.state().projects.find((p) => p.id === x.projectId)?.name]
            .join(' ')
            .toLowerCase()
            .includes(query),
      );
      pageIndex = Math.min(pageIndex, Math.max(0, Math.ceil(matches.length / 20) - 1));
      const filtered = matches.slice(pageIndex * 20, pageIndex * 20 + 20);
      d.querySelector('.title-review-tools').hidden = rows.length < 4 && !query;
      d.querySelector('.title-review-paging').classList.toggle('single-page', matches.length <= 20);
      d.querySelector('[data-title-prev]').disabled = pageIndex === 0;
      d.querySelector('[data-title-next]').disabled = (pageIndex + 1) * 20 >= matches.length;
      d.querySelector('[data-title-page]').textContent = matches.length
        ? pageIndex * 20 +
          1 +
          '–' +
          Math.min(matches.length, (pageIndex + 1) * 20) +
          ' of ' +
          matches.length
        : '0';
      d.querySelector('[data-title-list]').innerHTML =
        filtered
          .map((x) => {
            const project = engine.state().projects.find((p) => p.id === x.projectId);
            const pending=x.status==='waiting'||x.status==='generating',pendingText=x.status==='generating'?'Generating title…':x.attempts?'Retry queued…':'Waiting to generate…';
            return `<article class="title-suggestion" data-title-job="${esc(x.id)}" data-status="${x.status}"><input type="checkbox" data-title-select="${esc(x.id)}" aria-label="Apply ${esc(x.title || x.before)}" ${selected.has(x.id) && x.status === 'ready' ? 'checked' : ''} ${x.status !== 'ready' ? 'disabled' : ''}><div class="title-suggestion-body"><div class="title-suggestion-meta"><span>${esc(project?.name || 'Project')} · ${x.provider === 'codex' ? 'ChatGPT' : 'Claude'}${x.beforeOrigin === 'manual' ? ' · Manually named' : ''}</span><span>${x.status==='waiting'&&x.attempts?'Retry queued':labels[x.status]}</span></div><div class="title-name-comparison ${pending?'pending':''}"><div><small>${x.status === 'applied' ? 'Previous title' : x.status === 'stale' ? 'Original title' : 'Current title'}</small><span>${esc(x.before)}</span></div><span class="title-name-arrow" aria-hidden="true">${ic('right')}</span><div><small>${pending?'Status':x.status === 'applied' ? 'Applied title' : 'Suggested title'}</small><strong>${esc(x.title || (pending ? pendingText : 'No suggestion'))}</strong></div></div>${x.reason ? `<p class="cr-note">${esc(x.reason)}</p>` : ''}<div class="title-suggestion-actions">${x.status === 'applied' ? `<button class="cr-text-button" data-undo-title="${x.id}">Undo rename</button>` : ['failed', 'skipped', 'stale'].includes(x.status) ? `<button class="cr-text-button" data-retry-title="${x.id}">Suggest again</button>` : ''}${['waiting', 'generating', 'ready'].includes(x.status) ? `<button class="cr-text-button" data-dismiss-title="${x.id}">Dismiss</button>` : ''}</div></div></article>`;
          })
          .join('') ||
        '<div class="cr-empty">No title suggestions here. Select conversations or use “Suggest another title” from a conversation menu.</div>';
      d.querySelectorAll('[data-title-select]').forEach(
        (b) =>
          (b.onchange = () => {
            if (b.checked && selected.size >= 50) {
              b.checked = false;
              toast('Apply up to 50 titles at a time.');
              return;
            }
            b.checked ? selected.add(b.dataset.titleSelect) : selected.delete(b.dataset.titleSelect);
            updateCount();
          }),
      );
      d.querySelectorAll('[data-undo-title]').forEach(
        (b) => (b.onclick = () => undo([b.dataset.undoTitle])),
      );
      d.querySelectorAll('[data-dismiss-title]').forEach(
        (b) =>
          (b.onclick = async () => {
            b.disabled = true;
            try {
              await workspaceRequest('conversation-titles/dismiss', { ids: [b.dataset.dismissTitle] });
              await load();
            } catch (e) {
              d.querySelector('[data-title-status]').textContent = e.message;
              b.disabled = false;
            }
          }),
      );
      d.querySelectorAll('[data-retry-title]').forEach(
        (b) =>
          (b.onclick = () => {
            const job = rows.find((x) => x.id === b.dataset.retryTitle);
            d.close();
            showTitleSuggestions([{ projectId: job.projectId, sessionId: job.sessionId }]);
          }),
      );
      updateCount();
    }
    async function undo(jobIds) {
      try {
        const result = await workspaceRequest('conversation-titles/undo', { ids: jobIds });
        toast(
          result.skipped.length
            ? result.undone.length + ' restored; some titles changed since applying.'
            : 'Previous titles restored.',
        );
        if (d.open) await load();
      } catch (e) {
        toast(e.message);
      }
    }
    async function load() {
      if (loading || !d.open) return;
      loading = true;
      try {
        const all = await workspaceRequest('conversation-titles'),
          next = ids ? all.filter((x) => ids.has(x.id)) : all,
          nextSignature = JSON.stringify(next);
        if (!d.open) return;
        if (nextSignature !== signature) {
          signature = nextSignature;
          rows = next;
          for (const x of rows)
            if (x.status === 'ready' && !known.has(x.id)) {
              known.add(x.id);
              if (selected.size < 50) selected.add(x.id);
            }
          render();
        }
        const pending = rows.filter((x) => ['waiting', 'generating'].includes(x.status)).length;
        d.querySelector('[data-title-status]').textContent = pending
          ? pending + ' suggestion' + (pending === 1 ? '' : 's') + ' pending. Chats take priority.'
          : '';
      } catch (e) {
        if (d.open) d.querySelector('[data-title-status]').textContent = e.message;
      } finally {
        loading = false;
      }
    }
    d.querySelector('[data-title-search]').oninput = () => {
      pageIndex = 0;
      render();
    };
    d.querySelector('[data-title-prev]').onclick = () => {
      pageIndex--;
      render();
    };
    d.querySelector('[data-title-next]').onclick = () => {
      pageIndex++;
      render();
    };
    d.querySelector('[data-select-titles]').onclick = () => {
      selected = new Set(
        rows
          .filter((x) => x.status === 'ready')
          .slice(0, 50)
          .map((x) => x.id),
      );
      render();
    };
    d.querySelector('[data-apply-titles]').onclick = async () => {
      const chosen = rows.filter((x) => x.status === 'ready' && selected.has(x.id)).map((x) => x.id);
      if (busy || !chosen.length) return;
      busy = true;
      updateCount();
      try {
        const result = await workspaceRequest('conversation-titles/apply', { ids: chosen });
        selected.clear();
        await load();
        toast(
          result.applied.length +
            ' title' +
            (result.applied.length === 1 ? '' : 's') +
            ' applied.' +
            (result.skipped.length ? ' Some titles changed; request fresh suggestions.' : ''),
          result.applied.length ? () => undo(result.applied) : undefined,
        );
      } catch (e) {
        d.querySelector('[data-title-status]').textContent = e.message;
      } finally {
        busy = false;
        if (d.open) updateCount();
      }
    };
    d.addEventListener('close', () => clearInterval(timer));
    try {
      if (items) {
        const jobs = await workspaceRequest('conversation-titles/suggest', { items });
        ids = new Set(jobs.map((x) => x.id));
      }
      await load();
      if (d.open) timer = setInterval(load, 2500);
    } catch (e) {
      if (d.open) {
        d.querySelector('[data-title-list]').textContent = e.message;
        d.querySelector('[data-title-status]').textContent = 'No titles were changed.';
      }
    }
  }

  // Review outputs and manage the workspace without adding permanent chat chrome.
  // Reads the body as text first: a proxy timeout answers with an HTML page,
  // and r.json() on it surfaced Safari's "The string did not match the
  // expected pattern" instead of what happened.
  async function workspaceRequest(path,body){const r=await engine.api('/api/'+path,body===undefined?undefined:{method:'POST',body:JSON.stringify(body)});const text=await r.text();let j;try{j=text?JSON.parse(text):undefined;}catch{j=undefined;}if(!r.ok)throw new Error(j?.message?String(j.message):requestFailureText(r.status));if(j===undefined)throw new Error('The server sent an answer the panel could not read (HTTP '+r.status+'). Try again in a minute.');return j;}
  function requestFailureText(status){return [502,503,504,524].includes(status)?'The server took too long to answer (HTTP '+status+'). It may still be working; try again in a minute.':'Request failed (HTTP '+status+').';}
  function workspaceDialog(title,body){const d=document.createElement('dialog');d.className='cr-dialog workspace-dialog';const label='workspace-dialog-'+crypto.randomUUID();d.setAttribute('aria-labelledby',label);d.innerHTML=`<header><h2 id="${label}">${esc(title)}</h2><button class="cr-icon" aria-label="Close">${ic('x')}</button></header>${body}`;if(d.querySelector('form')){d.classList.add('workspace-form-dialog');d.querySelectorAll('select[name=conversation],select[name=after]').forEach(select=>{if(select.disabled||select.options.length<13)return;const options=[...select.options].map(x=>({value:x.value,text:x.text})),search=document.createElement('input');search.type='search';search.placeholder='Find a project or conversation';search.setAttribute('aria-label','Filter '+(select.name==='after'?'dependency conversations':'conversations'));select.before(search);search.oninput=()=>{const value=select.value,query=search.value.toLowerCase();select.replaceChildren(...options.filter(x=>!x.value||x.value===value||x.text.toLowerCase().includes(query)).map(x=>new Option(x.text,x.value)));select.value=value;};});}document.body.append(d);d.querySelector('header button').onclick=()=>d.close();d.addEventListener('click',e=>{const r=d.getBoundingClientRect();if(e.target===d&&(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom))d.close();});d.addEventListener('close',()=>{d.querySelectorAll('img').forEach(img=>{if(img.src.startsWith('blob:'))URL.revokeObjectURL(img.src);});d.remove();});d.showModal();return d;}
  async function loadConversationMeta(){try{const data=await workspaceRequest('workspace/metadata');if(JSON.stringify(data)!==JSON.stringify(conversationMeta)){conversationMeta=data;boardSignature='';refresh();}}catch{}}
  function renderBulk(){const bar=$('crBulkBar');bar.hidden=!bulkMode;$('crSelectToggle').textContent=bulkMode?'Done selecting':'Select';bar.querySelector('strong').textContent=bulkSelection.size+' selected';$('crBulkAll').textContent=bulkCandidates.length>500?'Select first 500 matches':'Select all matches';bar.querySelectorAll('[data-bulk]').forEach(b=>b.disabled=!bulkSelection.size);}
  async function bulkAction(action){
    const selected=cards().filter(x=>bulkSelection.has(x.k));if(!selected.length)return;
    if(action==='titles'){if(selected.length>50){toast('Select up to 50 conversations for title suggestions.');return;}showTitleSuggestions(selected.map(x=>({projectId:x.p.id,sessionId:x.c.sessionId})));return;}
    if(['read','unread','pin','unpin'].includes(action)){const before=selected.map(x=>({x,unread:x.unread,pinned:isStagePinned(x.p.id,x.c.sessionId)}));selected.forEach(x=>action==='read'||action==='unread'?engine.setConversationUnread(x.p.id,x.c.sessionId,action==='unread'):pinStage(x.p.id,x.c.sessionId,action==='pin'));toast('Updated '+selected.length+' conversations.',()=>{before.forEach(({x,unread,pinned})=>action==='read'||action==='unread'?engine.setConversationUnread(x.p.id,x.c.sessionId,unread):pinStage(x.p.id,x.c.sessionId,pinned));refresh();});refresh();return;}
    let tags;if(action==='tag'){const value=await engine.prompt({title:'Tag selected conversations',message:'Comma-separated tags. Leave blank to clear tags.',value:'',okText:'Apply'});if(value===null)return;tags=value.split(',').map(x=>x.trim()).filter(Boolean);}
    const previous=selected.map(x=>({projectId:x.p.id,sessionId:x.c.sessionId,archived:!!conversationMeta[x.k]?.archived,tags:conversationMeta[x.k]?.tags||[]}));
    try{conversationMeta=await workspaceRequest('workspace/metadata',{items:selected.map(x=>({projectId:x.p.id,sessionId:x.c.sessionId,...(tags?{tags}:{archived:action==='archive'})}))});bulkSelection.clear();boardSignature='';refresh();toast('Updated '+selected.length+' conversations.',async()=>{try{conversationMeta=await workspaceRequest('workspace/metadata',{items:previous});boardSignature='';refresh();}catch(e){toast(e.message);}});}catch(e){toast(e.message);}
  }
  $('crSelectToggle').onclick=()=>{bulkMode=!bulkMode;bulkSelection.clear();boardSignature='';renderBoard();};
  $('crBulkAll').onclick=()=>{bulkCandidates.slice(0,500).forEach(x=>bulkSelection.add(x.k));boardSignature='';renderBoard();};
  $('crBulkClear').onclick=()=>{bulkSelection.clear();boardSignature='';renderBoard();};
  $('crBulkBar').querySelectorAll('[data-bulk]').forEach(b=>b.onclick=()=>bulkAction(b.dataset.bulk));
  function conversationOptions(value=''){return cards().map(x=>`<option value="${esc(x.k)}" ${value===x.k?'selected':''}>${esc(conversationLabelText(x.p,x.c))}</option>`).join('');}
  const artifactKinds={image:'Image',file:'File',preview:'Preview',test:'Test result'};
  async function artifactFile(item,download=false){const r=await engine.api('/api/workspace/artifact-file?id='+encodeURIComponent(item.id));if(!r.ok)throw new Error('File is unavailable');const blob=await r.blob(),url=URL.createObjectURL(blob);if(download){const a=document.createElement('a');a.href=url;a.download=item.original?.split('/').pop()||item.title;a.click();setTimeout(()=>URL.revokeObjectURL(url),5000);return;}return url;}
  // ---- Artifact thumbnails: ONE lazy loader for the page and the Results popover ----
  // Only cards near the viewport fetch bytes (at most ART_MAX_FETCH at a time);
  // a card that leaves aborts its fetch, and a loaded image far off screen
  // gives its object URL back and loads again when it returns.
  const ART_MAX_FETCH=4,ART_NEAR='700px 0px',ART_FAR='3500px 0px',ART_PAGE=48;
  function createImageLoader(){
    const tracked=new Map();let near=null,far=null,active=0,queue=[],peak=0;
    const mark=(img,stateName)=>{const box=img.closest('.artifact-image');if(box)box.dataset.state=stateName;};
    // The scroller to measure against. A box that merely has overflow:auto
    // but grows with its content would count every card as visible.
    function rootFor(candidate){
      if(!candidate)return null;
      const o=getComputedStyle(candidate).overflowY;
      if(o!=='auto'&&o!=='scroll')return null;
      return candidate.getBoundingClientRect().height>innerHeight*1.5?null:candidate;
    }
    function release(s,img){if(s.url){URL.revokeObjectURL(s.url);s.url='';}img.removeAttribute('src');}
    function cancel(s,img){if(s.ctl){s.ctl.abort();s.ctl=null;}queue=queue.filter(x=>x!==img);}
    function evict(img){const s=tracked.get(img);if(!s)return;cancel(s,img);release(s,img);far?.unobserve(img);s.status='idle';mark(img,'pending');}
    async function load(img){
      const s=tracked.get(img);if(!s)return;
      s.status='loading';s.ctl=new AbortController();const ctl=s.ctl;active++;peak=Math.max(peak,active);
      try{
        const r=await engine.api('/api/workspace/artifact-file?id='+encodeURIComponent(s.id),{signal:ctl.signal});
        if(!r.ok)throw new Error('unavailable');
        const url=URL.createObjectURL(await r.blob());
        if(s.ctl!==ctl||!tracked.has(img)){URL.revokeObjectURL(url);return;}
        s.url=url;s.status='loaded';s.ctl=null;
        img.onerror=()=>{release(s,img);s.status='failed';mark(img,'failed');};
        img.src=url;mark(img,'ready');far?.observe(img);
      }catch(e){
        if(ctl.signal.aborted||s.ctl!==ctl)return;
        s.ctl=null;s.status='failed';mark(img,'failed');
      }finally{active--;pump();}
    }
    function pump(){while(active<ART_MAX_FETCH&&queue.length){const img=queue.shift(),s=tracked.get(img);if(s&&s.status==='queued')load(img);}}
    function onNear(entries){
      for(const e of entries){
        const img=e.target,s=tracked.get(img);if(!s)continue;
        if(e.isIntersecting&&s.status==='idle'){s.status='queued';queue.push(img);}
        else if(!e.isIntersecting&&(s.status==='queued'||s.status==='loading')){cancel(s,img);s.status='idle';}
      }
      pump();
    }
    function onFar(entries){for(const e of entries)if(!e.isIntersecting&&tracked.get(e.target)?.status==='loaded')evict(e.target);}
    return {
      /** Call after the cards are in the DOM, with the element that scrolls them. */
      attach(scroller){
        const root=rootFor(scroller);
        if(near&&near.root===root)return;
        near?.disconnect();far?.disconnect();
        near=new IntersectionObserver(onNear,{root,rootMargin:ART_NEAR});
        far=new IntersectionObserver(onFar,{root,rootMargin:ART_FAR});
        for(const [img,s] of tracked){near.observe(img);if(s.status==='loaded')far.observe(img);}
      },
      track(img,id){tracked.set(img,{id,status:'idle',url:'',ctl:null});mark(img,'pending');near?.observe(img);},
      /** Abort every fetch, give back every object URL, forget every card. */
      reset(){
        for(const [img,s] of tracked){cancel(s,img);release(s,img);}
        tracked.clear();queue=[];near?.disconnect();far?.disconnect();near=null;far=null;
      },
      stats:()=>({tracked:tracked.size,active,peak,loaded:[...tracked.values()].filter(s=>s.status==='loaded').length}),
    };
  }
  const artifactImages=createImageLoader();
  window.rcArtifactImages=artifactImages;

  function artifactContext(){
    const projects=new Map(),convs=new Map();
    for(const p of engine.state().projects){projects.set(p.id,p);for(const c of p.conversations||[])convs.set(p.id+'::'+c.sessionId,c);}
    return {projects,convs};
  }
  const artifactDate=v=>{const d=new Date(v);return isNaN(d)?'':d.toLocaleString(undefined,{month:'short',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit'});};
  function artifactCards(rows,origin,ctx=artifactContext(),empty='No saved outputs in this view.'){
    return rows.map(x=>{
      const project=ctx.projects.get(x.projectId),conversation=ctx.convs.get(x.projectId+'::'+x.sessionId);
      return `<article class="artifact-card" data-artifact="${esc(x.id)}">${x.kind==='image'?`<button class="artifact-image" data-view="${esc(x.id)}" data-state="pending" aria-label="View ${esc(x.title)}"><img alt=""></button>`:''}<div class="artifact-copy"><small><span class="art-kind art-kind-${esc(x.kind)}">${artifactKinds[x.kind]||esc(x.kind)}</span> · <time datetime="${esc(x.at)}" title="${esc(artifactDate(x.at))}">${esc(relativeDate(x.at))}</time></small><strong>${esc(x.title)}</strong>${x.kind==='test'?`<p class="test-result ${esc(x.status)}">${esc(x.summary)}</p><small>${x.source==='response'?'Reported by assistant':'Added manually'}</small>`:''}<small class="artifact-where">${esc(conversationLabelText(project,conversation))}</small><div class="artifact-actions">${x.url?`<a class="cr-secondary" href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">Open preview ${ic('up')}</a>`:x.file?`<button class="cr-secondary" data-download="${esc(x.id)}">Download</button>`:''}${(!origin||x.projectId!==origin.projectId||x.sessionId!==origin.sessionId)?`<button class="cr-text-button" data-source="${esc(x.id)}">Open conversation</button>`:''}${window.rcProjectSpaces?.enabled()&&x.file&&project?.kind!=='chat'?`<button class="cr-text-button" data-project-artifact="${esc(x.id)}">Add to project</button>`:''}<button class="cr-text-button" data-memory-artifact="${esc(x.id)}">Save to memory</button><button class="cr-icon" data-remove-artifact="${esc(x.id)}" aria-label="Remove from library">${ic('x')}</button></div></div></article>`;
    }).join('')||`<div class="cr-empty">${esc(empty)}</div>`;
  }
  function bindArtifacts(container,rows,reload,loader=artifactImages){
    const byId=new Map(rows.map(x=>[x.id,x]));
    container.querySelectorAll('[data-project-artifact]').forEach(b=>b.onclick=()=>window.rcProjectSpaces.importArtifact(byId.get(b.dataset.projectArtifact)));
    container.querySelectorAll('[data-memory-artifact]').forEach(b=>b.onclick=()=>saveArtifactMemory(byId.get(b.dataset.memoryArtifact)));
    container.querySelectorAll('.artifact-image img').forEach(img=>loader.track(img,img.closest('[data-artifact]').dataset.artifact));
    container.querySelectorAll('[data-view]').forEach(b=>b.onclick=async()=>{const x=byId.get(b.dataset.view);try{const url=await artifactFile(x),d=workspaceDialog(x.title,'<img class="artifact-large" alt="">');d.querySelector('img').src=url;d.querySelector('img').alt=x.title;d.addEventListener('close',()=>URL.revokeObjectURL(url),{once:true});}catch(e){toast(e.message);}});
    container.querySelectorAll('[data-download]').forEach(b=>b.onclick=()=>artifactFile(byId.get(b.dataset.download),true).catch(e=>toast(e.message)));
    container.querySelectorAll('[data-source]').forEach(b=>b.onclick=async()=>{const x=byId.get(b.dataset.source);b.closest('dialog')?.close();if(window.rcProjectSpaces?.enabled())await window.rcProjectSpaces.openConversation(x.projectId,x.sessionId);else{await engine.select(x.projectId,x.sessionId);open();}});
    container.querySelectorAll('[data-remove-artifact]').forEach(b=>b.onclick=async()=>{try{await workspaceRequest('workspace/artifacts/remove',{id:b.dataset.removeArtifact});reload();}catch(e){toast(e.message);}});
  }

  // ---- Artifacts page: agents on the left, a paged grid on the right ----
  const art={agent:'',kind:'',q:'',agentQuery:'',cursor:null,hasMore:false,shown:0,total:null,agents:[],counts:{},serial:0,loading:false,ctx:null,timer:0};
  const artNum=n=>Number(n||0).toLocaleString();
  const artScope=()=>{if(!art.agent)return {};const i=art.agent.indexOf('::');return {projectId:art.agent.slice(0,i),sessionId:art.agent.slice(i+2)||'_none'};};
  function artQuery(cursor){
    const p=new URLSearchParams(artScope());
    if(art.kind)p.set('kind',art.kind);if(art.q)p.set('q',art.q);if(cursor)p.set('cursor',cursor);p.set('limit',String(ART_PAGE));
    return 'workspace/artifacts/page?'+p;
  }
  function artWriteUrl(){
    if(!/^\/(activity\/outputs|artifacts)$/.test(location.pathname))return;
    const p=new URLSearchParams();if(art.agent)p.set('agent',art.agent);if(art.kind)p.set('kind',art.kind);
    const next=location.pathname+(p.size?'?'+p:'');
    if(next!==location.pathname+location.search)history.replaceState(history.state,'',next);
  }
  function artReadUrl(){
    const p=new URLSearchParams(location.search);
    art.agent=p.get('agent')||'';art.kind=['image','file','preview','test'].includes(p.get('kind'))?p.get('kind'):'';
    art.q='';$('artifactSearch').value='';
  }
  function artAgentLabel(a,ctx=art.ctx){
    const project=ctx.projects.get(a.projectId),conversation=ctx.convs.get(a.projectId+'::'+a.sessionId);
    return {title:conversation?.title||(a.sessionId?'Removed conversation':'Project level'),project:project?.name||'Unknown project'};
  }
  function renderArtifactAgents(){
    const list=$('artifactAgents'),pick=$('artifactAgentPick'),ctx=art.ctx,q=art.agentQuery.trim().toLowerCase();
    const total=art.agents.reduce((n,a)=>n+a.count,0);
    const rows=art.agents.map(a=>({a,l:artAgentLabel(a,ctx),key:a.projectId+'::'+a.sessionId}));
    const shown=rows.filter(r=>!q||(r.l.title+' '+r.l.project).toLowerCase().includes(q));
    const cap=150,visible=shown.slice(0,cap);
    const item=(key,title,sub,selected,latest)=>`<button type="button" class="art-agent" data-agent="${esc(key)}" aria-pressed="${selected}"><strong>${esc(title)}</strong><small>${esc(sub)}</small>${latest?`<small class="art-agent-latest">Latest: ${esc(latest)}</small>`:''}</button>`;
    list.innerHTML=item('','All agents, latest first',artNum(total)+' artifacts · '+artNum(art.agents.length)+' agents',!art.agent)
      +visible.map(r=>item(r.key,r.l.title,r.l.project+' · '+artNum(r.a.count)+' · '+relativeDate(r.a.latestAt),art.agent===r.key,r.a.latestTitle)).join('')
      +(shown.length>cap?`<p class="art-note">${artNum(shown.length-cap)} more. Search to narrow the list.</p>`:'')
      +(!shown.length?'<p class="art-note">No agent matches.</p>':'');
    list.querySelectorAll('[data-agent]').forEach(b=>b.onclick=()=>selectArtifactAgent(b.dataset.agent));
    pick.innerHTML=`<option value="">All agents, latest first (${artNum(total)})</option>`+rows.map(r=>`<option value="${esc(r.key)}">${esc(r.l.title)} · ${esc(r.l.project)} (${artNum(r.a.count)})</option>`).join('');
    if(art.agent&&!rows.some(r=>r.key===art.agent))pick.insertAdjacentHTML('beforeend',`<option value="${esc(art.agent)}">This conversation (no artifacts)</option>`);
    pick.value=art.agent;
    list.querySelector('[aria-pressed=true]')?.scrollIntoView?.({block:'nearest'});
  }
  function renderArtifactKinds(){
    const sum=Object.values(art.counts).reduce((n,v)=>n+v,0);
    const names=[['','All',sum],['image','Images',art.counts.image],['file','Files',art.counts.file],['preview','Previews',art.counts.preview],['test','Tests',art.counts.test]];
    $('artifactKinds').innerHTML=names.map(([k,n,c])=>`<button type="button" data-kind="${k}" class="${art.kind===k?'selected':''}" aria-pressed="${art.kind===k}">${n}<span class="art-count">${artNum(c)}</span></button>`).join('');
    $('artifactKinds').querySelectorAll('button').forEach(b=>b.onclick=()=>{art.kind=b.dataset.kind;artWriteUrl();loadArtifactGrid();});
  }
  function renderArtifactSummary(){
    const el=$('artifactSummary'),more=$('artifactMore');
    const bits=[];
    if(art.agent){const a=art.agents.find(x=>x.projectId+'::'+x.sessionId===art.agent);if(a){const l=artAgentLabel(a);bits.push(l.title+' · '+l.project);}}
    else bits.push('All agents, latest first');
    if(art.q)bits.push('matching "'+art.q+'"');
    bits.push(art.loading&&!art.shown?'loading…':art.total!=null?'showing '+artNum(art.shown)+' of '+artNum(art.total):'showing '+artNum(art.shown)+(art.hasMore?' so far':''));
    el.textContent=bits.join(' · ');
    more.hidden=!art.hasMore;more.disabled=art.loading;more.textContent=art.loading?'Loading…':'Load more';
  }
  function artScroller(){return $('crArtifacts');}
  async function loadArtifactGrid(){
    const serial=++art.serial,grid=$('artifactItems');
    art.loading=true;art.cursor=null;art.hasMore=false;art.shown=0;art.total=null;
    artifactImages.reset();
    grid.setAttribute('aria-busy','true');grid.innerHTML='<div class="cr-empty art-loading">Loading artifacts…</div>';
    renderArtifactKinds();renderArtifactSummary();
    try{
      const res=await workspaceRequest(artQuery());
      if(serial!==art.serial)return;
      art.loading=false;art.ctx=artifactContext();
      art.counts=res.counts||art.counts;art.cursor=res.nextCursor;art.hasMore=res.hasMore;art.shown=res.items.length;art.total=res.total;
      const origin=art.agent?artScope():null;
      grid.innerHTML=artifactCards(res.items,origin&&{projectId:origin.projectId,sessionId:origin.sessionId==='_none'?'':origin.sessionId},art.ctx,art.q||art.kind?'Nothing matches these filters.':'No saved outputs yet.');
      bindArtifacts(grid,res.items,reloadArtifacts);
      artifactImages.attach(artScroller());
      grid.removeAttribute('aria-busy');
      renderArtifactKinds();renderArtifactSummary();artWriteUrl();
    }catch(e){
      if(serial!==art.serial)return;
      art.loading=false;grid.removeAttribute('aria-busy');
      grid.innerHTML='<div class="cr-empty art-error" role="alert"><span></span> <button type="button" class="cr-secondary" data-retry>Try again</button></div>';
      grid.querySelector('span').textContent=e.message||'Could not load artifacts.';
      grid.querySelector('[data-retry]').onclick=()=>loadArtifactGrid();
      renderArtifactSummary();
    }
  }
  async function loadMoreArtifacts(){
    if(art.loading||!art.hasMore)return;
    const serial=art.serial;art.loading=true;renderArtifactSummary();
    try{
      const res=await workspaceRequest(artQuery(art.cursor));
      if(serial!==art.serial)return;
      art.loading=false;art.cursor=res.nextCursor;art.hasMore=res.hasMore;art.shown+=res.items.length;
      const grid=$('artifactItems'),tmp=document.createElement('div'),origin=art.agent?artScope():null;
      tmp.innerHTML=artifactCards(res.items,origin&&{projectId:origin.projectId,sessionId:origin.sessionId==='_none'?'':origin.sessionId},art.ctx);
      bindArtifacts(tmp,res.items,reloadArtifacts);
      grid.append(...tmp.children);
      artifactImages.attach(artScroller());
      renderArtifactSummary();
    }catch(e){
      if(serial!==art.serial)return;
      art.loading=false;renderArtifactSummary();toast(e.message||'Could not load more.');
    }
  }
  function selectArtifactAgent(key){
    if(art.agent===key)return;
    art.agent=key;artWriteUrl();renderArtifactAgents();loadArtifactGrid();
  }
  async function loadArtifacts(){
    // Agents and the first page together: two small requests, not the library.
    if(!art.initialised){art.initialised=true;artReadUrl();}
    const serial=++art.serial,list=$('artifactAgents');
    list.innerHTML='<p class="art-note">Loading agents…</p>';
    try{
      const res=await workspaceRequest('workspace/artifacts/agents');
      if(serial!==art.serial)return;
      art.agents=res.agents;art.ctx=artifactContext();renderArtifactAgents();
    }catch(e){
      if(serial!==art.serial)return;
      list.innerHTML='<p class="art-note art-error" role="alert"></p>';list.firstChild.textContent=e.message;
    }
    loadArtifactGrid();
  }
  const reloadArtifacts=()=>loadArtifacts();
  function artifactCleanup(){art.serial++;artifactImages.reset();clearTimeout(art.timer);}
  async function addArtifact(pid,sid,reload){const current=pid&&sid?pid+'::'+sid:key(),d=workspaceDialog('Add to artifact library',`<form class="workspace-form"><label>Conversation<select name="conversation">${conversationOptions(current)}</select></label><label>Type<select name="kind"><option value="file">Screenshot or file</option><option value="preview">Preview link</option><option value="test">Test result</option></select></label><label>Title<input name="title" placeholder="Optional title"></label><label id="artifactValueLabel">File path<input name="value" required placeholder="/tmp/screenshot.png"></label><label class="test-status-field" hidden>Result<select name="status"><option value="passed">Passed</option><option value="failed">Failed</option><option value="reported">Reported</option></select></label><p role="alert"></p><footer><button class="cr-primary">Save</button></footer></form>`);const f=d.querySelector('form');f.elements.kind.onchange=()=>{const kind=f.elements.kind.value;d.querySelector('#artifactValueLabel').firstChild.textContent=kind==='file'?'File path':kind==='preview'?'Preview URL':'Test summary';f.elements.value.placeholder=kind==='file'?'/tmp/screenshot.png':kind==='preview'?'https://…':'Tests: 24 passed';d.querySelector('.test-status-field').hidden=kind!=='test';};f.onsubmit=async e=>{e.preventDefault();const [projectId,sessionId]=f.elements.conversation.value.split('::'),kind=f.elements.kind.value;f.querySelector('button').disabled=true;try{await workspaceRequest('workspace/artifacts',{projectId,sessionId,title:f.elements.title.value,...(kind==='file'?{path:f.elements.value.value}:kind==='preview'?{url:f.elements.value.value}:{summary:f.elements.value.value,status:f.elements.status.value})});d.close();reload();}catch(err){f.querySelector('[role=alert]').textContent=err.message;f.querySelector('button').disabled=false;}};}
  async function showResults(target = engine.state()) {
    const { projectId, sessionId } = target;
    if (!sessionId) {
      toast('Open a conversation first.');
      return;
    }
    const d = workspaceDialog(
      'Conversation results',
      `<div class="results-toolbar"><div class="cr-tabs" role="group" aria-label="Result type"><button data-result-kind="" class="selected">All</button><button data-result-kind="image">Screenshots</button><button data-result-kind="preview">Previews</button><button data-result-kind="test">Tests</button></div><button class="cr-icon" data-scan aria-label="Scan conversation outputs" title="Scan conversation outputs">${ic('refresh')}</button><button class="cr-secondary" data-add>${ic('plus')} Add output</button></div><div class="artifact-grid" data-results>Loading…</div><div class="art-more"><button class="cr-secondary" data-more hidden>Load more</button></div><p class="results-note" data-results-note></p>`,
    );
    d.classList.add('results-dialog');
    // Paged and filtered by the server: a conversation can hold thousands of
    // rows. Files stay out of this view, as before.
    const loader = createImageLoader(),
      more = d.querySelector('[data-more]');
    let filter = '',
      request = 0,
      cursor = null,
      loadingMore = false;
    d.addEventListener('close', () => {
      request++;
      loader.reset();
    });
    const pageUrl = (after) =>
      'workspace/artifacts/page?projectId=' + encodeURIComponent(projectId) + '&sessionId=' + encodeURIComponent(sessionId) +
      '&kind=' + (filter || 'image,preview,test') + '&limit=' + ART_PAGE + (after ? '&cursor=' + after : '');
    function render(res, append) {
      const area = d.querySelector('[data-results]'),
        ctx = artifactContext();
      cursor = res.nextCursor;
      more.hidden = !res.hasMore;
      more.disabled = false;
      if (append) {
        const tmp = document.createElement('div');
        tmp.innerHTML = artifactCards(res.items, target, ctx);
        bindArtifacts(tmp, res.items, () => load(), loader);
        area.append(...tmp.children);
      } else {
        loader.reset();
        area.innerHTML = artifactCards(res.items, target, ctx);
        bindArtifacts(area, res.items, () => load(), loader);
      }
      loader.attach(d);
      d.querySelectorAll('[data-result-kind]').forEach((b) => {
        b.classList.toggle('selected', b.dataset.resultKind === filter);
      });
    }
    async function load(scan = false) {
      const serial = ++request,
        b = d.querySelector('[data-scan]');
      b.disabled = true;
      try {
        const report = scan ? await workspaceRequest('workspace/artifacts/scan-report', { projectId, sessionId }) : null;
        if (!d.open || serial !== request) return;
        render(await workspaceRequest(pageUrl()), false);
        if (!d.open || serial !== request) return;
        // A tab or Load more fetches a page only; the note and the warnings
        // belong to the last scan and stay.
        if (!scan && !d.querySelector('[data-results-note]').textContent) d.querySelector('[data-results-note]').textContent = 'Test summaries are reported results.';
        if (scan) {
          d.querySelector('[data-results-note]').textContent = (report.truncated ? 'Checked the latest ' + report.scanned + ' history entries; older entries remain. ' : 'Checked conversation replies and image references. ') + 'Test summaries are reported results.';
          d.querySelector('[data-results-warnings]')?.remove();
        }
        if (report?.warnings.length) {
          const details = document.createElement('details');
          details.dataset.resultsWarnings = '';
          details.className = 'results-note';
          const summary = document.createElement('summary');
          summary.textContent = report.warnings.length + ' image reference' + (report.warnings.length === 1 ? '' : 's') + ' could not be added';
          details.append(summary);
          for (const item of report.warnings) {
            const line = document.createElement('p');
            line.textContent = item.path + ' · ' + item.reason;
            details.append(line);
          }
          d.append(details);
        }
      } catch (e) {
        if (d.open) d.querySelector('[data-results-note]').textContent = e.message;
      } finally {
        if (serial === request) b.disabled = false;
      }
    }
    d.querySelectorAll('[data-result-kind]').forEach(
      (b) =>
        (b.onclick = () => {
          filter = b.dataset.resultKind;
          load();
        }),
    );
    more.onclick = async () => {
      if (loadingMore || !cursor) return;
      loadingMore = true;
      more.disabled = true;
      const serial = request;
      try {
        const res = await workspaceRequest(pageUrl(cursor));
        if (d.open && serial === request) render(res, true);
      } catch (e) {
        more.disabled = false;
        toast(e.message);
      } finally {
        loadingMore = false;
      }
    };
    d.querySelector('[data-add]').onclick = () => addArtifact(projectId, sessionId, () => load());
    d.querySelector('[data-scan]').onclick = () => load(true);
    load(true);
  }

  async function loadPlanner(){try{plannerRows=await workspaceRequest('queue');renderPlanner();}catch(e){$('plannerItems').textContent=e.message;}}
  function queueReason(item,queues=plannerRows){
    if(item.dispatching)return 'Interrupted delivery · review conversation before resuming';
    const reasons=[];
    if(item.contextReview)reasons.push(item.contextReview.reason+' · Review required');
    if(item.paused)reasons.push(item.error?'Paused: '+item.error:'Paused');
    if(item.notBefore>Date.now())reasons.push('Scheduled '+new Date(item.notBefore).toLocaleString());
    const dep=cards().find(x=>x.c.sessionId===item.afterSessionId);
    if(dep&&['running','background'].includes(dep.status))reasons.push('Waiting for '+dep.c.title);
    if(!reasons.length){const target=cards().find(x=>x.c.sessionId===item.sessionId),queue=Object.values(queues).find(rows=>rows.some(x=>x.id===item.id))||[],head=queue.find(x=>x.sessionId===item.sessionId);reasons.push(head&&head.id!==item.id?'Waiting for earlier message':target&&['running','background'].includes(target.status)?'Waiting for current turn':'Ready to send');}
    return reasons.join(' · ');
  }
  function renderPlanner(){const pid=$('plannerProject').value;const rows=Object.entries(plannerRows).filter(([p])=>!pid||pid===p).flatMap(([projectId,items])=>items.map((item,index)=>({projectId,item,index}))).filter(({item})=>!['bot_event','bot_brief'].includes(item.sender?.kind));$('plannerItems').innerHTML=rows.map(({projectId,item,index})=>{const project=engine.state().projects.find(p=>p.id===projectId),conversation=cards().find(x=>x.c.sessionId===item.sessionId)?.c,[primary,secondary]=conversationLabels(project,conversation);return `<article class="planner-item" draggable="true" data-queue="${esc(item.id)}" data-project="${esc(projectId)}"><span class="planner-order" title="Drag to reorder">${index+1}</span><div class="planner-copy"><strong>${esc(primary)}</strong><small class="planner-conversation">${esc(secondary)}</small><p>${esc(item.text)}</p><small>${esc([engine.queueFileLabel(item),queueReason(item)].filter(Boolean).join(' · '))}</small></div><div class="planner-actions"><button class="cr-icon" data-move="-1" aria-label="Move up">${ic('up')}</button><button class="cr-icon" data-move="1" aria-label="Move down">${ic('down')}</button><button class="cr-secondary" data-edit>Edit</button><button class="cr-secondary" data-pause>${item.contextReview?'Review and resume':item.paused||item.dispatching?'Resume':'Pause'}</button><button class="cr-icon" data-remove aria-label="Remove queued message">${ic('x')}</button></div></article>`;}).join('')||'<div class="cr-empty">No messages waiting. Plan a message to get started.</div>';
    $('plannerItems').querySelectorAll('[data-queue]').forEach(el=>{const p=el.dataset.project,id=el.dataset.queue,item=plannerRows[p].find(x=>x.id===id);el.querySelector('[data-edit]').onclick=()=>editPlannedMessage(p,item);el.querySelector('[data-pause]').onclick=()=>item.contextReview?window.rcProjectSpaces.reviewQueue(p,item,loadPlanner):workspaceRequest('queue/edit',{projectId:p,id,paused:item.dispatching?false:!item.paused}).then(loadPlanner).catch(e=>toast(e.message));el.querySelector('[data-remove]').onclick=()=>workspaceRequest('queue/remove',{projectId:p,id}).then(loadPlanner).catch(e=>toast(e.message));el.querySelectorAll('[data-move]').forEach(b=>b.onclick=()=>movePlanned(p,id,Number(b.dataset.move)));el.ondragstart=e=>e.dataTransfer.setData('text/plain',JSON.stringify({projectId:p,id}));el.ondragover=e=>e.preventDefault();el.ondrop=e=>{e.preventDefault();try{const moved=JSON.parse(e.dataTransfer.getData('text/plain'));if(moved.projectId!==p)return;const items=plannerRows[p],from=items.findIndex(x=>x.id===moved.id),to=items.findIndex(x=>x.id===id);movePlanned(p,moved.id,to-from);}catch{}};});}
  async function movePlanned(pid,id,delta){const ids=plannerRows[pid].map(x=>x.id),from=ids.indexOf(id),to=Math.max(0,Math.min(ids.length-1,from+delta));ids.splice(from,1);ids.splice(to,0,id);try{await workspaceRequest('queue/reorder',{projectId:pid,ids});await loadPlanner();}catch(e){toast(e.message);loadPlanner();}}
  function editPlannedMessage(pid,item) {
    const current=item?pid+'::'+item.sessionId:key();
    const d=workspaceDialog(item?'Edit planned message':'Plan a message',`<form class="workspace-form"><label>Conversation<select name="conversation" ${item?'disabled':''}>${conversationOptions(current)}</select></label><label>Message<textarea name="prompt" rows="5" placeholder="Add instructions, or queue files on their own">${esc(item?.text||'')}</textarea></label>${item?`<small>${esc(engine.queueFileLabel(item))}</small>`:'<label>Attach files<input type="file" name="files" multiple></label><div data-files></div>'}<label>Start no earlier than<input name="time" type="datetime-local"></label><label>Wait until this conversation is idle<select name="after"><option value="">No dependency</option>${conversationOptions()}</select></label><label class="workspace-check"><input type="checkbox" name="paused" ${item?.paused?'checked':''}>Keep paused until I resume it</label><p role="alert"></p><footer><button class="cr-primary" type="submit">${item?'Save changes':'Add to queue'}</button></footer></form>`);
    const f=d.querySelector('form'), submit=f.querySelector('[type=submit]'), alert=f.querySelector('[role=alert]');
    const files=[], controller=new AbortController(), requestId=crypto.randomUUID();
    let sending=false;
    d.addEventListener('close',()=>controller.abort(),{once:true});
    function renderFiles(){
      f.querySelector('[data-files]').innerHTML=files.map((entry,i)=>`<div class="workspace-actions"><span>${esc(entry.file.name)}</span><button type="button" class="cr-icon" data-remove-file="${i}" aria-label="Remove ${esc(entry.file.name)}" ${sending?'disabled':''}>${ic('x')}</button></div>`).join('');
      f.querySelectorAll('[data-remove-file]').forEach(b=>b.onclick=()=>{files.splice(Number(b.dataset.removeFile),1);renderFiles();});
    }
    if(!item)f.elements.files.onchange=()=>{
      for(const file of f.elements.files.files){
        if(file.size>50*1024*1024){alert.textContent=file.name+' exceeds 50 MB.';continue;}
        if(files.length>=20){alert.textContent='Attach up to 20 files per message.';break;}
        files.push({file,id:crypto.randomUUID(),saved:{}});
      }
      f.elements.files.value='';renderFiles();
    };
    if(item?.notBefore){const date=new Date(item.notBefore);f.elements.time.value=new Date(date-date.getTimezoneOffset()*60000).toISOString().slice(0,16);}
    if(item?.afterSessionId){const dep=cards().find(x=>x.c.sessionId===item.afterSessionId);f.elements.after.value=dep?.k||'';}
    f.onsubmit=async e=>{
      e.preventDefault();if(sending)return;
      if(!f.elements.prompt.value.trim()&&!files.length&&!item?.fileRefs?.length&&!item?.attachmentPrompt){alert.textContent='Add a message or attach a file.';return;}
      const [projectId,sessionId]=f.elements.conversation.value.split('::'),afterSessionId=f.elements.after.value.split('::')[1]||'';
      const body={projectId,sessionId,id:item?.id,prompt:f.elements.prompt.value,notBefore:f.elements.time.value?new Date(f.elements.time.value).getTime():0,afterSessionId,paused:f.elements.paused.checked,...(!item?{requestId}:{})};
      sending=true;submit.disabled=true;f.elements.conversation.disabled=true;if(!item){f.elements.files.disabled=true;renderFiles();}
      try {
        const chat=engine.state().projects.find(p=>p.id===projectId)?.kind==='chat';
        for(const entry of files){
          alert.textContent='Preparing '+entry.file.name+'…';
          if(chat){
            if(!entry.saved[projectId]){
              const uploaded=await engine.uploadBinary('/api/chats/'+encodeURIComponent(projectId)+'/files',entry.file,entry.id,progress=>{alert.textContent='Uploading '+entry.file.name+' · '+progress+'%';},controller.signal);
              entry.saved[projectId]=uploaded.files.map(file=>({fileId:file.id,versionId:file.latestVersionId}));
            }
            (body.fileRefs??=[]).push(...entry.saved[projectId]);
          }else{
            entry.data??=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(new Error('Could not read '+entry.file.name));reader.readAsDataURL(entry.file);});
            (body.attachments??=[]).push({name:entry.file.name,data:entry.data});
          }
        }
        if(!d.open)return;
        await workspaceRequest(item?'queue/edit':'queue',body);d.close();loadPlanner();
      }catch(err){alert.textContent=err.message;}
      finally{sending=false;submit.disabled=false;f.elements.conversation.disabled=!!item;if(!item){f.elements.files.disabled=false;renderFiles();}}
    };
  }
  function workspaceProjectOptions(){return '<option value="">All projects</option>'+engine.state().projects.map(p=>`<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');}
  on('chatResults',()=>showResults());on('crArtifactsTab',()=>showSection('artifacts'));on('crPlannerTab',()=>showSection('planner'));
  on('artifactAdd',()=>addArtifact(null,null,loadArtifacts));on('artifactRefresh',loadArtifacts);on('plannerAdd',()=>editPlannedMessage());on('plannerRefresh',loadPlanner);
  $('artifactSearch').oninput=()=>{clearTimeout(art.timer);art.timer=setTimeout(()=>{const q=$('artifactSearch').value.trim();if(q!==art.q){art.q=q;loadArtifactGrid();}},250);};$('artifactAgentSearch').oninput=()=>{art.agentQuery=$('artifactAgentSearch').value;renderArtifactAgents();};$('artifactAgentPick').onchange=()=>selectArtifactAgent($('artifactAgentPick').value);$('artifactMore').onclick=loadMoreArtifacts;$('plannerProject').onchange=renderPlanner;
  
  setInterval(()=>{if(document.hidden)return;loadConversationMeta();if(section==='planner')loadPlanner();},5000);setTimeout(loadConversationMeta,1000);

  setMode('closed'); projectNav(false); refresh();
  return { showPage:next=>showSection(next,true), workspaceRows:()=>cards().map(x=>({...x,url:window.rcProjectSpaces?.conversationPath(x.p,x.c.sessionId)})), setStageHidden,
    archivedUsageNote,
    projectCost:async(id,force=false)=>{await loadProjectCosts(force);return {row:costRows().find(r=>r.projectId===id),error:costError,ready:!!costSnapshot,pricing:costSnapshot?.pricing};},
    addFileToMemory:(ownerId,file,versionId)=>memoryFilePicker(false,{ownerId,file,versionId}),memoryContext:showMemoryContext, editMemory, memorySettings:()=>settings('memory'), showProjectMemory:pid=>{showSection('memory',true);$('memoryProject').innerHTML=memoryOptions(pid);$('memoryProject').value=pid;memoryConversations();loadMemory();}, openChat:()=>{setMode('page');open();}, closeChat:close, showBoard:()=>showSection('board',true), selectWorkScope:selectProjectScope, notify:toast, renderRuns, showCosts:(projectId)=>{costFilter=projectId||null;renderCostDetails();costDialog.showModal();loadProjectCosts(true);}, showSettings:settings, mountSettings:(host,tab)=>{if(host)settingsTab(tab,host);else unmountSettings();}, settingsSection:()=>settingSection, conversationMenu, openUtility, closeUtility, error:message=>{ $('crBoardError').textContent=message; }, open, refresh, event, rememberPosition, restorePosition, isOpen:()=>mode!=='closed', beforeSwitch:rememberPosition, afterHistory:restorePosition, showAccounts:()=>showSection('accounts') };
};
