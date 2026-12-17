import { type LatestTurn, type TurnStep, finalReply, renderTurn } from './transcript.js';
import { readLatestTurn } from './transcript-file.js';
import type { HookPayload } from './claude-code.js';

export interface TurnCaptureDeps {
  /** Read the latest turn of a transcript path. Injectable so tests need no file. */
  read?: (path: string) => Promise<LatestTurn | undefined>;
  sleep?: (ms: number) => Promise<void>;
  /** Re-reads while the transcript still lags the reply the host reported. */
  retries?: number;
  retryDelayMs?: number;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The tail of a reply, whitespace-collapsed, for checking the transcript has caught up with it. */
const tailOf = (s: string) => s.replace(/\s+/g, ' ').trim().slice(-60);

/**
 * The text to store for the turn that just ended, or undefined when there is nothing to keep.
 *
 * The host writes its transcript asynchronously, so at `Stop` the file can still end at the
 * previous turn. The reply the host hands over directly (`last_assistant_message`) is the
 * reliable half: the transcript is trusted only once its last message ends with that reply.
 * If it never catches up, the reply is stored alone rather than glued to the wrong prompt.
 */
export async function buildTurnContent(
  payload: HookPayload,
  deps: TurnCaptureDeps = {},
): Promise<string | undefined> {
  const read = deps.read ?? readLatestTurn;
  const sleep = deps.sleep ?? wait;
  const retries = deps.retries ?? 3;
  const delay = deps.retryDelayMs ?? 150;
  const reply = payload.lastAssistantMessage?.trim() ?? '';

  let turn: LatestTurn | undefined;
  if (payload.transcriptPath) {
    for (let i = 0; i <= retries; i++) {
      turn = await read(payload.transcriptPath).catch(() => undefined);
      // Without a reply from the host there is nothing to compare against: take the file as it is.
      if (!reply || (turn && tailOf(finalReply(turn)) === tailOf(reply))) break;
      turn = undefined;
      if (i < retries) await sleep(delay);
    }
  }

  const steps: TurnStep[] = turn ? [...turn.steps] : [];
  // A reply the host reported but the transcript does not (yet) contain still belongs to the turn.
  if (reply && tailOf(finalReply({ user: '', steps })) !== tailOf(reply)) {
    steps.push({ kind: 'text', text: reply });
  }
  return renderTurn({ user: turn?.user ?? '', steps });
}
