import type { Todo } from '../../api/sched';

/** The four steps a task goes through, in order. */
export const STEPS = ['Memory', 'Claimed', 'Working', 'Done'] as const;
export type Step = (typeof STEPS)[number];

export type Attention = 'failed' | 'lost' | 'broken' | 'dependency_dead';

export interface Stage {
  /** Index into {@link STEPS} of the step it is at; 4 once everything is finished. */
  at: number;
  /** One short phrase for the row. */
  label: string;
  /** Why a person should look at it now, if they should. */
  attention?: Attention;
  /** Waiting for other tasks to finish. */
  waiting: boolean;
}

const ATTENTION_TEXT: Record<Attention, string> = {
  failed: 'Last attempt failed',
  lost: 'Lost contact',
  broken: 'Stopped after 3 failures',
  dependency_dead: 'A prerequisite will not finish',
};
export const attentionText = (a: Attention): string => ATTENTION_TEXT[a];

/**
 * Where a todo stands, from facts the scheduler already gives: its status, whether memory was
 * pulled, what it waits for, and its newest attempt. Pure rules, nothing is asked of the server.
 */
export function stageOf(todo: Pick<Todo, 'assignment' | 'task' | 'last_attempt'>): Stage {
  const task = todo.task;
  if (!task) return { at: 0, label: 'Unknown', waiting: false };
  const blocked = task.blocked_by.length > 0;
  const dead = task.blocked_by.some((b) => b.dead);
  const last = todo.last_attempt;
  const waiting = blocked && !dead;

  if (task.status === 'done') return { at: 4, label: 'Done', waiting: false };
  if (task.status === 'rejected' || task.status === 'cancelled') {
    return { at: 4, label: task.status === 'rejected' ? 'Rejected' : 'Cancelled', waiting: false };
  }

  const attention: Attention | undefined = dead
    ? 'dependency_dead'
    : task.metadata.circuit_broken === true
      ? 'broken'
      : last?.status === 'lost'
        ? 'lost'
        : last?.outcome === 'failed'
          ? 'failed'
          : undefined;
  const flag = attention ? { attention } : {};

  if (last?.status === 'running') {
    return { at: 2, label: `Attempt #${last.attempt} running`, waiting, ...flag };
  }
  if (task.status === 'running') return { at: 2, label: 'Working', waiting, ...flag };
  if (task.status === 'claimed') {
    const handedOff = last?.outcome === 'handed_off';
    return { at: 2, label: handedOff ? 'Open in a terminal' : 'Claimed', waiting, ...flag };
  }
  if (attention) return { at: 1, label: ATTENTION_TEXT[attention], waiting, ...flag };
  if (waiting) return { at: 0, label: 'Waiting for others', waiting };
  // Assigned and nobody has touched it: the memory is the first thing to read.
  return todo.assignment.pulled_at
    ? { at: 1, label: 'Memory read, not claimed', waiting }
    : { at: 0, label: 'To do', waiting };
}

/** The row's coloured edge: nothing yet, under way, finished, or waiting on others. A problem overrides all three. */
export type Tone = 'idle' | 'going' | 'done' | 'wait';
export const toneOf = (s: Stage): Tone =>
  s.at >= 4 ? 'done' : s.waiting ? 'wait' : s.at >= 2 ? 'going' : 'idle';

/** Collections: how far along, 0 to 1. An empty collection has made no progress. */
export const share = (done: number, total: number): number => (total > 0 ? done / total : 0);
