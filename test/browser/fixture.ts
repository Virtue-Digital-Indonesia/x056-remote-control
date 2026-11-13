// Isolated gateway for browser checks. All identities and transcripts are fixtures.
import { appendFileSync, mkdtempSync, mkdirSync, realpathSync, writeFileSync, symlinkSync, readdirSync, lstatSync, utimesSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { STORAGE_SWEEPER, StorageApprovers, type StorageSweeper } from '../../server/storage-sweeper.js';
import { keyFingerprint } from '../../server/webauthn.js';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createApp } from '../../server/main.js';
import { SessionManager } from '../../server/manager.js';
import { ChatCapabilities } from '../../server/chat-capabilities.js';
import { AccountRegistry } from '../../src/accounts.js';
import { ProjectRegistry } from '../../server/projects.js';
import { AccountAnalytics } from '../../src/account-analytics.js';
// realpath: macOS's tmpdir is under the /var symlink, and a Chat's cwd check compares real paths.
const fixtureRoot=process.env.X056_TEST_CHAT?resolve('.deploy/chat-browser'):realpathSync(tmpdir());mkdirSync(fixtureRoot,{recursive:true});
const dir=mkdtempSync(join(fixtureRoot,'x056-browser-')), state=join(dir,'state'), pub=join(dir,'public');
mkdirSync(state,{recursive:true});mkdirSync(pub);
for(const file of ['panel.html','control-room.js','control-room.css','rc-chat.js','rc-chat.css','project-spaces.js','project-spaces.css','webauthn.js','sw.js','manifest.webmanifest']) symlinkSync(file==='panel.html' && process.env.X056_TEST_PANEL ? process.env.X056_TEST_PANEL : resolve(['control-room.js','control-room.css'].includes(file) ? process.env.X056_TEST_ASSETS || 'server/public' : 'server/public',file),join(pub,file));
const specs=[{name:'primary',configDir:join(dir,'primary')},{name:'backup',configDir:join(dir,'backup')},{name:'chatgpt',configDir:join(dir,'chatgpt'),provider:'codex' as const}];
for(const file of ['workspace.js','workspace.css','gsap.min.js','motion.js','terminal.js','agent-tree.js','composer-format.js'])symlinkSync(resolve('server/public',file),join(pub,file));
const registry=AccountRegistry.init(join(state,'accounts.json'),specs);registry.markOk('primary');registry.markLimited('backup',Math.floor(Date.now()/1000)+3600);registry.markOk('chatgpt');
for(const s of specs) { mkdirSync(s.configDir,{recursive:true});writeFileSync(join(s.configDir,'.claude.json'),JSON.stringify({oauthAccount:{displayName:s.name==='primary'?'Personal workspace':'Backup workspace',emailAddress:s.name+'@example.test'}})); }
const projects=ProjectRegistry.load(join(state,'projects.json'));
const many = process.env.X056_TEST_MANY === '1';
const p=projects.create('Website refresh',dir), p2=projects.create('Research workspace',dir);
// X056_TEST_RICH_REPLY=1 also makes each transcript 120 numbered messages,
// more than one history page, so "Show earlier messages" appears.
const rich=process.env.X056_TEST_RICH_REPLY==='1';
const titles=['Build the new homepage','Review accessibility findings','Update the component library'];
let first='';
for(const title of titles){const sid=randomUUID();if(!first)first=sid;projects.addConversation(p.id,sid,title,'claude'); const transcriptDir=join(specs[0].configDir,'projects','fixture');mkdirSync(transcriptDir,{recursive:true});writeFileSync(join(transcriptDir,sid+'.jsonl'),Array.from({length:rich?120:24},(_,i,n=rich?120:24)=>JSON.stringify({type:i%2?'assistant':'user',uuid:randomUUID(),timestamp:new Date(Date.now()-(n-i)*60000).toISOString(),message:{role:i%2?'assistant':'user',...(i%2?{model:'claude-sonnet-5',usage:{input_tokens:1000,output_tokens:300,cache_read_input_tokens:4000}}:{}),content:[{type:'text',text:(i%2?'The layout is ready to review.\n\nWe have simplified the navigation and improved the reading area. The next step is checking this conversation on desktop and mobile.':'Please improve the layout and keep the existing chat controls working.')+(rich?' (#'+i+')':'')}]}})).join('\n')+'\n');}
projects.addConversation(p2.id,randomUUID(),'Compare deployment options','claude');
if (process.env.X056_TEST_SESSION_TIMER === '1') {
  projects.addConversation(p2.id, randomUUID(), 'Codex planned follow-up', 'codex');
  // Legacy Claude conversation under a project whose default is now Codex.
  projects.setProvider(p.id, 'codex');
  const timer = [
    { type: 'assistant', timestamp: '2026-09-08T09:33:35.586Z', message: { content: [{ type: 'tool_use', id: 'timer-call', name: 'CronCreate', input: { cron: '0 12 8 9 *', prompt: 'Fixture cutover at 19:00 WIB', recurring: false } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'timer-call', content: 'Scheduled one-shot task 578ed466 (0 12 8 9 *). Session-only (not written to disk, dies when Claude exits).' }] } },
  ];
  appendFileSync(join(specs[0].configDir, 'projects', 'fixture', first + '.jsonl'), timer.map(row => JSON.stringify(row)).join('\n') + '\n');
}
// X056_TEST_CODEX_TIERS=1: a ChatGPT catalog with service tiers (Ultrafast on
// two models only) and a ChatGPT conversation to pick a Speed on.
if (process.env.X056_TEST_CODEX_TIERS === '1') {
  const tier = (ids: string[]) => ids.map((id) => id === 'priority' ? { id, name: 'Fast', description: '2x speed, increased usage' } : { id, name: 'Ultrafast', description: 'The fastest available responses for latency-sensitive work.' });
  const levels = ['low', 'medium', 'high', 'xhigh', 'ultra'].map((effort) => ({ effort }));
  writeFileSync(join(specs[2].configDir, 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', visibility: 'list', supported_reasoning_levels: levels, service_tiers: tier(['priority', 'ultrafast']) },
    { slug: 'gpt-6-astra', display_name: 'GPT-6-Astra', visibility: 'list', supported_reasoning_levels: levels, service_tiers: tier(['priority', 'ultrafast']) },
    { slug: 'gpt-5.6-terra', display_name: 'GPT-5.6-Terra', visibility: 'list', supported_reasoning_levels: levels, service_tiers: tier(['priority']) },
  ] }));
  projects.addConversation(p2.id, randomUUID(), 'Speed ChatGPT chat', 'codex');
}
// X056_TEST_GIT=1: a real git project (new conversations may ask for a worktree)
// holding one conversation that already has one (the header chip, Remove worktree).
if (process.env.X056_TEST_GIT === '1') {
  const repo = join(dir, 'billing-api');
  mkdirSync(repo);
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...a], { cwd: repo, stdio: 'pipe' });
  g('init', '--initial-branch=main'); writeFileSync(join(repo, 'README.md'), 'billing\n'); g('add', '.'); g('commit', '-m', 'init');
  const pg = projects.create('Billing API', repo);
  const sid = randomUUID(), id8 = sid.slice(0, 8), path = join(repo, '.claude', 'worktrees', 'rc-' + id8), branch = 'rc/fix-invoice-rounding-' + id8;
  g('worktree', 'add', '-b', branch, '--', path, 'HEAD');
  projects.addConversation(pg.id, sid, 'Fix invoice rounding', 'claude', 'manual', { path, branch, baseRef: 'HEAD', createdAt: Date.now() });
  projects.addConversation(pg.id, randomUUID(), 'Plain conversation', 'claude');
}
if (many) {
  registry.markOk('backup');
  projects.addConversation(p2.id,randomUUID(),'ChatGPT research notes','codex');
  for (let i=1;i<=30;i++) {
    const project=projects.create('Project '+String(i).padStart(2,'0')+' — Client workspace',dir);
    for(let j=1;j<=20;j++) projects.addConversation(project.id,randomUUID(),'Conversation '+String(j).padStart(2,'0')+' — Review the implementation and customer feedback','claude');
  }
}
const pending = {[first]:{projectId:p.id,sessionId:first,question:'Which landing page should we publish?',options:['Main page','Campaign page'],at:new Date().toISOString()}};
if(many){const sid=projects.get(p.id)!.conversations!.find(c=>c.title==='Review accessibility findings')!.sessionId;pending[sid]={projectId:p.id,sessionId:sid,question:'The review is complete. What should I work on next?',options:[],at:new Date().toISOString()};}
writeFileSync(join(state,'questions.json'),JSON.stringify(pending));
const metrics=new AccountAnalytics(state);const a=metrics.begin('primary','claude','test-model');a.observe({type:'assistant',message:{id:'1',model:'test-model',usage:{input_tokens:3000,output_tokens:700,cache_read_input_tokens:5000}}});a.finish('completed');
// X056_TEST_RICH_REPLY=1 (the iOS UI tests): the fake CLI runs three tool
// calls, four seconds apart (long enough to see a turn mid-way), then answers with a Markdown table and asks two questions whose
// options are long enough to wrap on a phone.
const table=rich?'\n\n| Item | Blocker | What I need from you |\n|---|---|---|\n| **Public specimen lookup** | Registry verification and activation remain pending. | Permission for scoped registry reads. |\n| Formats | Four families unsupported | Verified templates |':'';
const richAsk='\n<<<ASK\nquestion: May I lift that hold for six synthetic OCR tests and bounded read-only catalogue checks?\noptions: Approve this limited scope | Keep the hold until the source owner confirms\nquestion: Are labelled simulation summaries acceptable for the four unsupported document families?\noptions: Accept summaries for the demo | Require verified templates before the demo\n>>>';
const steps=rich?([['Read',{file_path:'src/home.tsx'}],['Edit',{file_path:'src/home.tsx'}],['Bash',{command:'npm test'}]] as const).flatMap(([name,input],i)=>[{event:{type:'assistant',message:{content:[{type:'tool_use',id:'step-'+i,name,input}]}}},{delayMs:4000},{event:{type:'user',message:{content:[{type:'tool_result',tool_use_id:'step-'+i,content:'ok'}]}}}]):[];
const fake=resolve('test/bin/fake-claude');const scenario=join(dir,'scenario.jsonl');writeFileSync(scenario,[{event:{type:'system',subtype:'init'}},{delayMs:many?10000:1200},...steps,{event:{type:'assistant',message:{content:[{type:'text',text:'Fixture response received.'+table}],usage:{input_tokens:10,output_tokens:8}}}},{event:{type:'result',subtype:'success',is_error:false,result:'Fixture response received.'+table+(rich?richAsk:'')+(process.env.X056_TEST_ASK_BATCH?'\n<<<ASK\nquestion: Which colour should the header use?\noptions: Red | Blue\nquestion: Which size should the logo be?\noptions: Small | Large\n>>>':'')}},{exit:0}].map(x=>JSON.stringify(x)).join('\n'));process.env.X056_FAKE_SCENARIO=scenario;process.env.X056_FAKE_SCENARIO_RESUME=scenario;
if(process.env.X056_TEST_SPACE_DISABLE==='1'){
  const seed=new SessionManager({stateDir:state,workspaceRoot:dir,chatEnabled:true,projectSpacesEnabled:true});seed.setProjectAutomationPauser(()=>{});
  const space=seed.createProjectSpace({requestId:'disabled-fixture-space-001',name:'Retained disabled Project'}),chat=seed.createChat({requestId:'disabled-fixture-chat-001',name:'Retained disabled Chat',spaceId:space.id});
  seed.enqueue(chat.id,{sessionId:chat.lastSessionId,text:'Review after feature disable',requestId:'disabled-fixture-message-001',paused:true,notBefore:Date.now()+3600000});
  seed.onModuleDestroy();
}
// X056_TEST_STORAGE=1: a workspace with two idle, dirty worktrees (their
// node_modules land in the manifest) and the test-only passkey as approver.
const storageFixture=process.env.X056_TEST_STORAGE==='1';
if(storageFixture){
  const sw=join(dir,'storage-ws'),site=join(sw,'site');
  const g=(cwd:string,...a:string[])=>execFileSync('git',a,{cwd,stdio:'ignore',env:{...process.env,GIT_AUTHOR_NAME:'f',GIT_AUTHOR_EMAIL:'f@f',GIT_COMMITTER_NAME:'f',GIT_COMMITTER_EMAIL:'f@f'}});
  mkdirSync(join(site,'src'),{recursive:true});g(site,'init','-q','-b','main');
  writeFileSync(join(site,'.gitignore'),'node_modules/\ndist/\n');writeFileSync(join(site,'package.json'),'{}');writeFileSync(join(site,'package-lock.json'),'{}');writeFileSync(join(site,'src','index.js'),'1');
  g(site,'add','-A');g(site,'commit','-q','-m','init');
  for(const name of ['checkout-redesign','search-filters']){const wt=join(sw,name);g(site,'worktree','add','-q','-b',name,wt);mkdirSync(join(wt,'node_modules','react'),{recursive:true});writeFileSync(join(wt,'node_modules','react','index.js'),'x'.repeat(300000));writeFileSync(join(wt,'src','index.js'),'edited');}
  mkdirSync(join(sw,'search-filters','dist'));writeFileSync(join(sw,'search-filters','dist','bundle.js'),'y'.repeat(120000));
  const old=new Date(Date.now()-40*86400000),age=(p:string):void=>{const st=lstatSync(p);if(st.isDirectory()&&!st.isSymbolicLink())for(const n of readdirSync(p))age(join(p,n));if(!st.isSymbolicLink())utimesSync(p,old,old);};age(sw);
  const key=createRequire(import.meta.url)('./storage-passkey.cjs') as {credentialId:string;coseB64url:()=>string};
  mkdirSync(join(state,'webauthn'),{recursive:true});writeFileSync(join(state,'webauthn','credentials.json'),JSON.stringify([{id:key.credentialId,publicKey:key.coseB64url(),counter:0,label:'Fixture phone',createdAt:Date.now()-86400000}]));
  // Pinned as the one approver by id AND key fingerprint (it was registered after the seed date).
  new StorageApprovers(state).add({id:key.credentialId,key:keyFingerprint(key.coseB64url()),label:'Fixture phone'},'fixture');
}
// X056_TEST_STORAGE=volumes: a seeded manifest with one idle node_modules and
// two unused Docker volumes, a database one (dataVolume) and a recognised cache.
if(process.env.X056_TEST_STORAGE==='volumes'){
  const d=join(state,'storage-sweeper'),id=(r:string,t:string)=>createHash('sha256').update(r+'\0'+t).digest('hex').slice(0,16);
  const items=[
    {rule:'M1',target:join(dir,'site-redesign','node_modules'),bytes:412*1048576,reason:'dependencies in an idle checkout (no activity for 21 days)',evidence:{},action:'rm-dir',unit:'checkout:'+join(dir,'site-redesign'),executable:true},
    {rule:'M4',target:'docker:volume:ocr-pp-lab_db',bytes:1.4*1073741824,reason:'unused named volume; looks like a data volume (db): approve only if it is disposable',evidence:{name:'ocr-pp-lab_db',looksLikeData:'db',composeProject:'ocr-pp-lab'},action:'docker',unit:'docker',executable:true,command:['docker','volume','rm','ocr-pp-lab_db'],mayHoldData:true,dataVolume:true},
    {rule:'M4',target:'docker:volume:obs-gocache',bytes:2.1*1073741824,reason:'unused named volume; looks like a build cache (gocache)',evidence:{name:'obs-gocache',looksLikeCache:'gocache'},action:'docker',unit:'docker',executable:true,command:['docker','volume','rm','obs-gocache'],mayHoldData:true},
  ].map(i=>({id:id(i.rule,i.target),...i}));
  mkdirSync(join(d,'manifests'),{recursive:true});
  writeFileSync(join(d,'manifests','run-fixture-volumes.json'),JSON.stringify({id:'run-fixture-volumes',createdAt:Date.now(),expiresAt:Date.now()+7*86400000,runId:'run-fixture-volumes',digest:'fixture',items,protected:[],auto:[],notes:[],truncated:false}));
  writeFileSync(join(d,'state.json'),JSON.stringify({currentManifest:'run-fixture-volumes'}));
}
const app=await createApp({token:'browser-fixture-token-0123456789',storage:{containerCaches:false,dind:false,processes:()=>[],mounts:()=>[]},stateDir:state,workspaceRoot:dir,claudePath:fake,panelPath:join(pub,'panel.html'),titleGenerator:async input=>{await new Promise(r=>setTimeout(r,300));return /keyboard/i.test(input.prompt)?'Keyboard navigation improvements':'Website layout improvements';}});
if(process.env.X056_TEST_CHAT)app.get(SessionManager).setChatCapabilities(new ChatCapabilities(state,()=>registry.list(),undefined as never,undefined as never,undefined,async account=>({account:account.name,errors:[],capabilities:[{key:'skill:rc-documents',name:'rc-documents',kind:'skill',state:'ready',fingerprint:'fixture-v1',invocation:'/rc-documents'},{key:'mcp:x056',name:'x056',kind:'mcp',state:'ready',fingerprint:'chat-files-v1'},{key:'plugin:fixture',name:'Fixture plugin',kind:'plugin',state:account.name==='backup'?'authorization-needed':'ready'}]})));
if(storageFixture)await app.get<StorageSweeper>(STORAGE_SWEEPER).sweep({trigger:'manual',dryRun:true}).done;
await app.listen(Number(process.env.X056_TEST_PORT||8768),'127.0.0.1');
console.log('Browser fixture ready at '+await app.getUrl());
