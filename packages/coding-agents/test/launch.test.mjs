import test from 'node:test';
import assert from 'node:assert/strict';
import { createLaunch, localProxyUrl } from '../dist/index.js';

test('Claude launcher preserves arguments and credentials, replaces only owned tags', () => {
  const env = { ANTHROPIC_API_KEY: 'fixture', ANTHROPIC_CUSTOM_HEADERS: 'x-tenant: test\nx-so-memory-session: old' };
  const launch = createLaunch({ client: 'claude', env, session:'s', workspace:'org/repo', args:['-p', 'hello world'] });
  assert.deepEqual(launch.args, ['-p', 'hello world']);
  assert.equal(launch.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8788');
  assert.equal(launch.env.ANTHROPIC_API_KEY, 'fixture');
  assert.match(launch.env.ANTHROPIC_CUSTOM_HEADERS, /x-tenant: test/);
  assert.match(launch.env.ANTHROPIC_CUSTOM_HEADERS, /x-so-mind-session: claude:s/);
  assert.doesNotMatch(launch.env.ANTHROPIC_CUSTOM_HEADERS, /old/);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
});
test('Codex launcher uses Responses/SSE, env key and per-child metadata', () => {
  const launch = createLaunch({ client:'codex', env:{ OPENAI_API_KEY:'fixture-secret' }, session:'s', workspace:'org/repo', args:['exec','hello'] });
  assert.ok(launch.args.includes('model_providers.so_mind.wire_api="responses"'));
  assert.ok(launch.args.includes('model_providers.so_mind.supports_websockets=false'));
  assert.ok(launch.args.includes('model_providers.so_mind.env_key="OPENAI_API_KEY"'));
  assert.ok(!launch.args.join(' ').includes('fixture-secret'));
  assert.equal(launch.env.SO_MIND_CODING_SESSION, 'codex:s');
  assert.deepEqual(launch.args.slice(-2), ['exec','hello']);
});
test('Rejects remote proxy endpoints, bad metadata, missing API key or unsupported provider', () => {
  for (const url of ['https://localhost:8788', 'http://evil.test', 'http://127.0.0.1:8788/v1', 'http://u:p@localhost', 'http://127.0.0.1:8788/?x=1']) assert.throws(() => localProxyUrl(url));
  assert.throws(() => createLaunch({ client:'codex', env:{}, workspace:'x' }), /OPENAI_API_KEY/);
  assert.throws(() => createLaunch({ client:'claude', env:{ ANTHROPIC_API_KEY:'key', CLAUDE_CODE_USE_BEDROCK:'1' }, workspace:'x' }), /managed cloud/);
  assert.throws(() => createLaunch({ client:'codex', env:{ OPENAI_API_KEY:'x' }, session:'bad\nheader', workspace:'x' }), /Invalid/);
});

test('CLI entrypoint launches both clients with child-only settings and propagates exit codes', { skip: process.platform === 'win32' }, async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawn } = await import('node:child_process');
  const { createServer } = await import('node:http');
  const { fileURLToPath } = await import('node:url');
  const dir = await mkdtemp(join(tmpdir(),'so-mind-launch-fixture-'));
  const health = createServer((req,res)=>{res.setHeader('content-type','application/json');res.end('{"status":"ok"}');});
  await new Promise(r=>health.listen(0,'127.0.0.1',r));
  t.after(async()=>{health.closeAllConnections();await new Promise(r=>health.close(r));await rm(dir,{recursive:true,force:true});});
  const proxy = 'http://127.0.0.1:'+health.address().port;
  const fixture = '#!'+process.execPath+'\n'+
    'console.log(JSON.stringify({args:process.argv.slice(2),base:process.env.ANTHROPIC_BASE_URL,headers:process.env.ANTHROPIC_CUSTOM_HEADERS,session:process.env.SO_MIND_CODING_SESSION}));process.exit(17);';
  for (const client of ['claude','codex']) {
    await writeFile(join(dir,client),fixture,{mode:0o700});
    const cli = fileURLToPath(new URL('../dist/cli.js',import.meta.url));
    const child=spawn(process.execPath,[cli,client,'--proxy',proxy,'--session','fixture','--workspace','fixture/repo','--','hello world'],{
      cwd:dir,env:{PATH:dir+':'+process.env.PATH,HOME:dir,ANTHROPIC_API_KEY:'fixture',OPENAI_API_KEY:'fixture'},stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
    const code=await new Promise((resolve,reject)=>{child.on('exit',resolve);child.on('error',reject);});
    assert.equal(code,17,stderr);
    const received=JSON.parse(stdout);
    assert.equal(received.args.at(-1),'hello world');
    if(client==='claude') {assert.equal(received.base,proxy);assert.match(received.headers,/x-so-mind-session: claude:fixture/);}
    else {assert.equal(received.session,'codex:fixture');assert.ok(received.args.includes('model_provider="so_mind"'));}
  }
});
