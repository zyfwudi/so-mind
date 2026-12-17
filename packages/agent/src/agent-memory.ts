import { AgentMemoryConsolidation } from './agent-memory/consolidate.js';
import type { AgentMemoryOptions } from './agent-memory/types.js';

export * from './agent-memory/types.js';
export { MAX_SESSION_RECORD_CHARS } from './agent-memory/write.js';
export { ProjectUnderstandingError, type ProjectView } from './agent-memory/project.js';

/**
 * The agent-level memory facade. The implementation is a linear chain of layers
 * under `./agent-memory/`, each extending the one below it and only ever calling
 * down: core (identity / ACL / reads) -> versions -> write -> recall -> forget ->
 * lessons -> beliefs -> persona -> project -> consolidate. Split by responsibility, not by
 * API: the class a caller sees, and every public method on it, is unchanged.
 */
export class AgentMemory<
  M extends Record<string, unknown> = Record<string, unknown>,
> extends AgentMemoryConsolidation<M> {}

export function createAgentMemory<M extends Record<string, unknown> = Record<string, unknown>>(
  opts: AgentMemoryOptions<M>,
): AgentMemory<M> {
  return new AgentMemory(opts);
}
