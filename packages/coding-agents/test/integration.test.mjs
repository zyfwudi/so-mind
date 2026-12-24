import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { openCodingMemory } from '../dist/index.js';
const cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
const childExit=child=>new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'somind-native-fixture-'));
  let modelRequests=0;
  const trap=createServer((req,res)=>{modelRequests++;res.writeHead(500);res.end();});
  await new Promise(r=>trap.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+trap.address().port;
  const env={...process.env,OPENAI_API_KEY:'test-only-fake-key',OPENAI_BASE_URL:origin,
    SO_MIND_GATEWAY_BASE_URL:origin,SO_MIND_EMBEDDER:'gateway',SO_MIND_CHAT:'gateway',SO_MIND_PROFILE:'gateway'};
  t.after(async()=>{trap.closeAllConnections();await new Promise(r=>trap.close(r));await rm(dir,{recursive:true,force:true});assert.equal(modelRequests,0,'no model request may leave this integration');});
  const options={cwd:dir,storeDir:dir,workspace:'fixture/repo'};
  async function hook(client,event,payload={},capture=false){
    const child=spawn(process.execPath,[cli,'hook',client,'--store-dir',dir,'--workspace','fixture/repo',...(capture?['--capture']:[])],{cwd:dir,env,stdio:['pipe','pipe','pipe']});
    const exit=childExit(child);let stdout='',stderr='';
    child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
    child.stdin.end(JSON.stringify({hook_event_name:event,session_id:'native-1',cwd:dir,...payload}));
    assert.equal(await exit,0,stderr);
    return stdout.trim()?JSON.parse(stdout):{};
  }
  return {dir,options,env,hook};
}

test('Codex native hooks inject shared memory and capture only matched final turn',async t=>{
  const {dir,options,hook}=await fixture(t);
  const seed=await openCodingMemory(options);
  await seed.agent.remember({content:'Zirconium fixture convention: use teal filenames for tests.',layer:'L1',visibility:'private'});
  await seed.close();
  const start=await hook('codex','SessionStart',{source:'startup'});
  assert.match(start.hookSpecificOutput.additionalContext,/memory_recall/);
  const event=await hook('codex','UserPromptSubmit',{turn_id:'turn-a',prompt:'What is the Zirconium fixture convention?'},true);
  assert.match(event.hookSpecificOutput.additionalContext,/teal filenames/);
  await hook('codex','Stop',{turn_id:'wrong',last_assistant_message:'wrong turn'},true);
  const before=await openCodingMemory(options);
  assert.equal((await before.agent.recallUnified('wrong turn',{excludeRaw:false,k:10})).some(m=>m.content.includes('wrong turn')),false);
  await before.close();
  await hook('codex','Stop',{turn_id:'turn-a',last_assistant_message:'Teal filenames are used for tests.'},true);
  await hook('codex','Stop',{turn_id:'turn-a',last_assistant_message:'duplicate should not capture'},true);
  const memory=await openCodingMemory(options);
  const hits=await memory.agent.recallUnified('Zirconium fixture convention',{excludeRaw:false,k:20});
  assert.ok(hits.some(h=>h.content.includes('Teal filenames are used for tests.')));
  assert.ok(!hits.some(h=>h.content.includes('duplicate should not capture')));
  await memory.close();
  assert.deepEqual(await readdir(join(dir,'coding-hooks','pending')),[]);
  const crossClient=await hook('claude','UserPromptSubmit',{session_id:'claude-new',prompt:'What was the Zirconium fixture convention?'});
  assert.match(crossClient.hookSpecificOutput.additionalContext,/Zirconium fixture convention/);
  const other=await openCodingMemory(options);
  const derived=(await other.agent.recallUnified('Zirconium fixture convention',{k:20})).find(h=>h.layer==='L1'&&h.sourceIds.length);
  assert.ok(derived);
  const evidence=await other.agent.expandReference({id:derived.id,track:'episodic',toLayer:'L0'});
  assert.ok(evidence.some(h=>h.content.includes('Teal filenames are used for tests.')));
  await other.close();
});

test('Claude native events reuse the same store; capture opt-in and interruption',async t=>{
  const {options,hook}=await fixture(t);
  const memory=await openCodingMemory(options);
  await memory.agent.remember({content:'Shared architectural fixture: prefer explicit service boundaries.',layer:'L1',visibility:'private'});
  await memory.close();
  const context=await hook('claude','UserPromptSubmit',{prompt:'Shared architectural fixture'});
  assert.match(context.hookSpecificOutput.additionalContext,/explicit service boundaries/);
  await hook('claude','Stop',{last_assistant_message:'opt-out answer'});
  await hook('claude','UserPromptSubmit',{prompt:'interrupted fixture'},true);
  await hook('claude','Interrupt',{},true);
  await hook('claude','Stop',{last_assistant_message:'interrupted answer'},true);
  await hook('claude','UserPromptSubmit',{prompt:'Completed fixture prompt'},true);
  await hook('claude','Stop',{last_assistant_message:'Completed fixture answer'},true);
  const opened=await openCodingMemory(options);
  const hits=await opened.agent.recallUnified('fixture',{excludeRaw:false,k:20});
  assert.ok(hits.some(h=>h.content.includes('Completed fixture answer')));
  assert.ok(!hits.some(h=>/opt-out answer|interrupted answer/.test(h.content)));
  await opened.close();
});

test('MCP real stdio handshake, discovery, validated private writes, recall and get',async t=>{
  const {dir,env,hook}=await fixture(t);
  await hook('codex','UserPromptSubmit',{turn_id:'evidence',prompt:'Quasar fixture decision'},true);
  await hook('codex','Stop',{turn_id:'evidence',last_assistant_message:'The unique evidence answer is indigo.'},true);
  const child=spawn(process.execPath,[cli,'mcp','--store-dir',dir,'--workspace','fixture/repo'],{cwd:dir,env,stdio:['pipe','pipe','pipe']});
  const exit=childExit(child);
  const reader=createInterface({input:child.stdout,crlfDelay:Infinity});
  const replies=reader[Symbol.asyncIterator]();
  let i=0;
  async function request(method,params={}){
    const id=++i;
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    const next=await replies.next();assert.equal(next.done,false);
    const response=JSON.parse(next.value);assert.equal(response.id,id);
    return response;
  }
  try{
    const init=await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fixture',version:'1'}});
    assert.equal(init.result.protocolVersion,'2025-11-25');
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
    const tools=await request('tools/list');assert.deepEqual(tools.result.tools.map(t=>t.name),['memory_recall','memory_get','memory_remember']);
    const bad=await request('tools/call',{name:'memory_remember',arguments:{content:'test',visibility:'public'}});
    assert.equal(bad.result.isError,true);
    const note='Cobalt fixture architecture: use SQLite for persistent local state.';
    const saved=await request('tools/call',{name:'memory_remember',arguments:{content:note}});
    const {id}=JSON.parse(saved.result.content[0].text);assert.ok(id);
    const get=await request('tools/call',{name:'memory_get',arguments:{id}});
    assert.match(get.result.content[0].text,/Cobalt fixture architecture/);
    const recall=await request('tools/call',{name:'memory_recall',arguments:{query:'Cobalt fixture architecture'}});
    assert.match(recall.result.content[0].text,/SQLite/);
    const prior=await request('tools/call',{name:'memory_recall',arguments:{query:'Quasar fixture decision'}});
    const belief=JSON.parse(prior.result.content[0].text).find(h=>h.layer==='L1'&&h.content.includes('Quasar'));
    assert.ok(belief);
    const evidence=await request('tools/call',{name:'memory_get',arguments:{id:belief.id,include_evidence:true}});
    assert.match(evidence.result.content[0].text,/The unique evidence answer is indigo/);
    const missing=await request('tools/call',{name:'memory_get',arguments:{id:'nonexistent-fixture'}});
    assert.equal(missing.result.content[0].text,'Memory not found');
    const memory=await openCodingMemory({cwd:dir,storeDir:dir,workspace:'fixture/repo'});
    const hit=await memory.agent.get(id);
    assert.equal(hit.content,note);
    await memory.close();
  }finally{child.stdin.end();assert.equal(await exit,0);reader.close();}
});

test('config prints mergeable native hooks, no inference configuration or implicit capture',async t=>{
  const {dir,env}=await fixture(t);
  async function gen(client,capture){
    const child=spawn(process.execPath,[cli,'config',client,'--store-dir',dir,'--workspace','fixture/repo',...(capture?['--capture']:[])],{cwd:dir,env,stdio:['ignore','pipe','pipe']});
    const exit=childExit(child);let out='';child.stdout.on('data',c=>out+=c);assert.equal(await exit,0);
    assert.doesNotMatch(out,/model_provider|base_url|api_key|fixture-only-fake-key/i);
    return JSON.parse(out).hooks;
  }
  const c=await gen('codex',false);
  assert.ok(c.SessionStart&&c.UserPromptSubmit&&c.SessionEnd);
  assert.equal(c.Stop,undefined);
  const a=await gen('claude',true);
  assert.ok(a.Stop&&a.Interrupt&&a.StopFailure);
  assert.match(a.Stop[0].hooks[0].command,/--capture/);
  assert.deepEqual(await readdir(dir),[],'config generator writes no settings');
});
