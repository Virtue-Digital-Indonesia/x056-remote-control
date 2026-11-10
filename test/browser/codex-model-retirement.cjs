const fs=require('fs'),assert=require('assert/strict'),{chromium}=require('/usr/local/lib/node_modules/playwright');
(async()=>{const html=fs.readFileSync('server/public/panel.html','utf8');const b=await chromium.launch({args:['--no-sandbox']});try{const p=await b.newPage();await p.setContent('<select id="model"></select>');const aliases=html.slice(html.indexOf('  var LEGACY_MODEL_IDS'),html.indexOf('  // The model actually sent'));
const options=html.slice(html.indexOf('  function setModelOptions'),html.indexOf('  // What "Auto model"'));
await p.addScriptTag({content:'var modelEl=document.getElementById("model");\nfunction syncAutoLabels(){}\n'+aliases+options});
const pick=(offered,saved)=>p.evaluate(([o,s])=>{setModelOptions([{value:'',label:'Auto'}].concat(o.map(v=>({value:v,label:v}))),s);return modelEl.value},[offered,saved]);
for(const tier of ['sol','luna'])assert.equal(await pick(['gpt-6-'+tier],'gpt-5.6-'+tier),'gpt-6-'+tier);
// GPT-6.1-Sol replaces GPT-6-Sol once the list offers it, and not before.
assert.equal(await pick(['gpt-6.1-sol','gpt-6-astra'],'gpt-6-sol'),'gpt-6.1-sol');
assert.equal(await pick(['gpt-6.1-sol'],'gpt-5.6-sol'),'gpt-6.1-sol');
assert.equal(await pick(['gpt-6-sol','gpt-6-astra'],'gpt-6-sol'),'gpt-6-sol');
assert.equal(await pick(['gpt-6-astra'],'gpt-6-sol'),'');
// Fable 5.1 and Fable 5 are retired from the Claude picker: a saved old id selects the `fable` alias (Fable 5.2).
const claude=['fable','opus','sonnet','haiku'];
for(const old of ['claude-fable-5-1','claude-fable-5'])assert.equal(await pick(claude,old),'fable');
assert.equal(await pick(claude,'fable'),'fable');
console.log('PASS browser picker migrates saved retired selections (GPT and old Fable ids) to the newest offered model');}finally{await b.close();}})().catch(e=>{console.error(e);process.exitCode=1});
