import { dirname, resolve } from 'node:path';
import { openProjectMemory, resolveStorePath, resolveWorkspace } from '@so-mind/agent';

export type CodingClient = 'claude' | 'codex';
export interface MemoryOptions {
  cwd?: string;
  storeDir?: string;
  workspace?: string;
}

export function workspaceOf(options: MemoryOptions): string {
  const workspace = options.workspace ?? resolveWorkspace(options.cwd);
  if (!/^[\w.@:/-]{1,200}$/.test(workspace)) throw new Error('Invalid workspace key');
  return workspace;
}

/** A local memory adapter, never an inference provider. The coding client owns
 * all prompts sent to its model, API keys, subscriptions and tool execution.
 * Explicitly disable all model lanes even if the client's environment has keys.
 */
export async function openCodingMemory(options: MemoryOptions = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const workspace = workspaceOf({ ...options, cwd });
  const storeDir = options.storeDir ? resolve(options.storeDir) : dirname(resolveStorePath({ cwd }));
  const opened = await openProjectMemory({
    cwd, storeDir, workspace, embedding: false, chat: false,
    gateway: { rerank: { enabled: false } }, chineseSegmenter: false,
  });
  return { ...opened, storeDir, workspace, close: () => opened.managed.close() };
}
export { handleHook, type HostHook, type HookOptions } from './hooks.js';
export { serveMcp, memoryTools } from './mcp.js';
