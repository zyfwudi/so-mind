import { resolve } from 'node:path';
import { handleHook, serveMcp, type CodingClient, type MemoryOptions } from './index.js';

const usage=`so-mind-code hook <codex|claude> [--store-dir PATH] [--workspace KEY] [--capture]
so-mind-code mcp [--store-dir PATH] [--workspace KEY]
so-mind-code config <codex|claude> [--store-dir PATH] [--workspace KEY] [--capture]
Native host hooks read JSON from stdin; MCP uses JSON-RPC over stdio.
No model provider, upstream credentials, subscription session or routing is changed.
`;
async function readHook():Promise<unknown> {
  const chunks:Buffer[]=[]; let bytes=0;
  for await(const chunk of process.stdin){
    const buf=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
    bytes+=buf.length;
    if(bytes>1024*1024) throw new Error('Hook payload too large');
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function parse(args:string[]) {
  const opts:MemoryOptions&{capture?:boolean}={};
  for(let i=0;i<args.length;i++){
    const key=args[i];
    if(key==='--capture'){opts.capture=true;continue;}
    if(key!=='--store-dir'&&key!=='--workspace')throw new Error('Unknown option '+key);
    const value=args[++i];
    if(!value||value.startsWith('--'))throw new Error('Missing value for '+key);
    if(key==='--store-dir')opts.storeDir=value;else opts.workspace=value;
  }
  return opts;
}
async function main(args:string[]):Promise<void> {
  const [command,...rest]=args;
  if(!command||command==='--help'||command==='-h'){process.stdout.write(usage);return;}
  // Keep stdout reserved for the native protocol, including dependency logs.
  console.log=console.info=console.debug=(...values:unknown[])=>console.error(...values);
  if(command==='config'){
    const [client,...flags]=rest;
    if(client!=='codex'&&client!=='claude')throw new Error('Unknown coding client');
    const opts=parse(flags);
    // Generate snippets only; never overwrite or modify host settings.
    function quote(value:string):string {
      if(process.platform==='win32'){
        if(/[%!&|<>^"\r\n]/.test(value))throw new Error('Path requires manual Windows shell quoting');
        return '"'+value+'"';
      }
      return "'" + value.replace(/'/g, "'\\''") + "'";
    }
    const args=[resolve(process.argv[1]),'hook',client,
      ...(opts.storeDir?['--store-dir',resolve(opts.storeDir)]:[]),
      ...(opts.workspace?['--workspace',opts.workspace]:[]),
      ...(opts.capture?['--capture']:[])];
    const cmd='node '+args.map(quote).join(' ');
    const events=['SessionStart','UserPromptSubmit',...(opts.capture?['Stop','Interrupt']:[]),'SessionEnd'];
    if(client==='claude'&&opts.capture)events.push('StopFailure');
    const hooks=Object.fromEntries(events.map(event=>[event,[{hooks:[{
      type:'command',command:cmd,timeout:['SessionEnd','Interrupt'].includes(event)?3:10,
    }]}]]));
    process.stdout.write(JSON.stringify({hooks},null,2)+'\n');
    return;
  }
  if(command==='mcp'){await serveMcp(parse(rest));return;}
  if(command==='hook') {
    try {
      const [client,...flags]=rest;
      if(client!=='codex'&&client!=='claude')throw new Error('Unknown coding client');
      const output=await handleHook(await readHook() as Parameters<typeof handleHook>[0],{...parse(flags),client:client as CodingClient});
      if(Object.keys(output).length)process.stdout.write(JSON.stringify(output)+'\n');
    } catch {
      // Never block a host's workflow on memory errors.
      process.stderr.write('so-mind-code: memory hook skipped\n');
    }
    return;
  }
  throw new Error(usage);
}
main(process.argv.slice(2)).catch(err=>{
  process.stderr.write('so-mind-code: '+(err instanceof Error?err.message:String(err))+'\n');
  process.exitCode=1;
});
