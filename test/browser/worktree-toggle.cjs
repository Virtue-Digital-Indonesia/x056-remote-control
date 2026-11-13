/* Per-conversation worktrees in the panel: the "Isolated git worktree" box appears only for a NEW conversation in a
 * git project (unchecked), the header shows the branch of a conversation that has one, and the conversation menu
 * offers "Remove worktree...". Needs the fixture started with X056_TEST_GIT=1. Optional: WT_SHOTS=/tmp/worktree. */
const assert=require('node:assert/strict');
const {chromium}=require('/usr/local/lib/node_modules/playwright');
const base=process.argv[2]||'http://127.0.0.1:8786',token='browser-fixture-token-0123456789';
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(base))throw Error('Use the isolated localhost fixture');
const shots=process.env.WT_SHOTS;
(async()=>{
 const browser=await chromium.launch({args:['--no-sandbox']});
 try{
  const checks=[],check=(name,value)=>{assert(value,name);checks.push(name);};
  for(const [label,width,height] of [['desktop',1440,1000],['phone',390,844]]){
   const context=await browser.newContext({viewport:{width,height}});await context.addInitScript(t=>localStorage.setItem('x056_token',t),token);
   const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.stack));
   const api=async path=>{const r=await context.request.get(base+path,{headers:{Authorization:'Bearer '+token}});assert(r.ok(),await r.text());return r.json();};
   const {projects}=await api('/api/projects');
   const git=projects.find(p=>p.name==='Billing API'),plain=projects.find(p=>p.name==='Website refresh');
   check(label+': the API marks the git project isGit and the other not',git.isGit===true&&plain.isGit===false);
   const withTree=git.conversations.find(c=>c.worktree),without=git.conversations.find(c=>!c.worktree);
   check(label+': the conversation row carries its worktree',withTree&&/^rc\/fix-invoice-rounding-/.test(withTree.worktree.branch));

   const open=async(pid,sid)=>{await page.goto(base+'/?project='+pid);await page.waitForSelector('#prompt',{state:'attached',timeout:15000});await page.waitForTimeout(1200);
    if(sid){const title=(projects.flatMap(p=>p.conversations).find(c=>c.sessionId===sid)||{}).title;await page.evaluate(t=>{const row=[...document.querySelectorAll('#projectList .conv')].find(r=>r.textContent.includes(t));row&&row.click();},title);await page.waitForTimeout(1000);}};
   const visible=async sel=>page.evaluate(s=>{const e=document.querySelector(s);return !!e&&!e.hidden&&e.getBoundingClientRect().width>0;},sel);

   // A new conversation in the git project: the box is there and unchecked.
   await open(git.id);
   await page.evaluate(()=>{const b=document.getElementById('newSessionBtn');b&&b.click();});
   await page.waitForTimeout(500);
   if(!await visible('#wtOptRow')){ // the sidebar "+" of the project, when the toolbar button is not the path
    await page.evaluate(()=>{const b=document.querySelector('[data-new-conversation]');b&&b.click();});await page.waitForTimeout(400);
   }
   check(label+': git project, new conversation: the worktree box is shown',await visible('#wtOptRow'));
   check(label+': unchecked by default',await page.evaluate(()=>document.getElementById('wtCheck').checked===false));
   if(shots)await page.screenshot({path:`${shots}/new-conversation-${width}.png`});

   // Checking it puts worktree:true on the send; unchecked sends none.
   const sent=[];
   await page.route('**/api/sessions',async route=>{sent.push(JSON.parse(route.request().postData()||'{}'));await route.abort();});
   await page.route('**/api/deliveries*',async route=>route.continue());
   await page.check('#wtCheck');
   await page.fill('#prompt','start in a worktree');await page.keyboard.press('Enter');await page.waitForTimeout(1200);
   const withFlag=sent.find(b=>b.prompt==='start in a worktree');
   check(label+': a checked box sends worktree:true',!!withFlag&&withFlag.worktree===true);
   await page.unroute('**/api/sessions');

   // An existing conversation: no box.
   await open(git.id,without.sessionId);
   check(label+': an existing conversation does not show the box',!await visible('#wtOptRow'));
   // A non-git project: no box either, even for a new conversation.
   await open(plain.id);
   await page.evaluate(()=>{const b=document.getElementById('newSessionBtn');b&&b.click();});await page.waitForTimeout(500);
   check(label+': a non-git project never shows the box',!await visible('#wtOptRow'));

   // The header chip names the branch, only for the conversation that has a worktree.
   await open(git.id,withTree.sessionId);
   check(label+': header chip shows the branch',await page.evaluate(b=>{const c=document.getElementById('wtChip');return !!c&&!c.hidden&&c.textContent===b;},withTree.worktree.branch));
   if(shots)await page.screenshot({path:`${shots}/header-chip-${width}.png`});
   await open(git.id,without.sessionId);
   check(label+': no chip on a plain conversation',await page.evaluate(()=>{const c=document.getElementById('wtChip');return !c||c.hidden;}));
   // The conversation menu offers "Remove worktree..." only for a conversation that has one; the dialog opens (not confirmed here).
   if(width>500){
    // The menu is the control room's own (right-click on any conversation row); its rows sit behind the chat, so the event is dispatched.
    const menuFor=async sid=>{await page.evaluate(id=>{const row=document.querySelector('.cr-task[data-session="'+id+'"]');row.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:300}));},sid);await page.waitForTimeout(300);return page.evaluate(()=>[...document.querySelectorAll('[role=menuitem]')].map(e=>e.textContent.trim()));};
    const yes=await menuFor(withTree.sessionId);check('menu: a worktree conversation offers Remove worktree',yes.some(t=>/^Remove worktree/.test(t)));
    await page.getByRole('menuitem',{name:/^Remove worktree/}).click();
    await page.waitForSelector('#wtRemoveOk',{timeout:5000});
    check('the dialog names the branch and a clean worktree can be removed',await page.evaluate(b=>{const d=document.querySelector('dialog[open]');return d.textContent.includes(b)&&!document.getElementById('wtRemoveOk').disabled;},withTree.worktree.branch));
    if(shots)await page.screenshot({path:`${shots}/remove-dialog-${width}.png`});
    await page.keyboard.press('Escape');await page.waitForTimeout(300);
    const no=await menuFor(without.sessionId);check('menu: a plain conversation does not',!no.some(t=>/worktree/i.test(t)));
    await page.keyboard.press('Escape');
   }
   assert.deepEqual(errors,[]);
   await context.close();
  }
  console.log('PASS worktree toggle, header chip:',checks.length,'checks');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
