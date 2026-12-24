import { runClient, type LaunchOptions } from './index.js';

const usage = `so-mind-code <claude|codex> [--proxy URL] [--session ID] [--workspace KEY] -- [client arguments]
Start so-mind-proxy separately. Set your upstream API key before launching.
Options affect only this child process; native user settings are not changed.
Reuse --session on resume when you want the same SoMind capture session.
`;

async function main(args: string[]): Promise<number> {
  const [client, ...rest] = args;
  if (!client || client === '--help' || client === '-h') {
    process.stdout.write(usage);
    return 0;
  }
  if (client !== 'claude' && client !== 'codex') throw new Error(usage);
  const options: LaunchOptions = { client };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--') { options.args = rest.slice(i + 1); break; }
    const value = rest[++i];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    switch (arg) {
      case '--proxy': options.proxyUrl = value; break;
      case '--session': options.session = value; break;
      case '--workspace': options.workspace = value; break;
      default: throw new Error(`Unknown option ${arg}; use -- before client arguments`);
    }
  }
  return runClient(options);
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(err => {
  process.stderr.write(`so-mind-code: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
