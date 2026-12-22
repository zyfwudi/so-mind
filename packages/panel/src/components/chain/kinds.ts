import {
  Bot,
  CheckSquare2,
  Compass,
  FileCode2,
  FileText,
  FolderGit2,
  Lightbulb,
  type LucideIcon,
  Search,
  Syringe,
  UserRound,
  Workflow,
} from 'lucide-react';
import type { NodeKind } from '../../lib/chain/graph';

export const KIND_ICON: Record<NodeKind, LucideIcon> = {
  workspace: FolderGit2,
  document: FileText,
  lessons: Lightbulb,
  'project-docs': FileCode2,
  persona: UserRound,
  project: Compass,
  recall: Search,
  inject: Syringe,
  chain: Workflow,
  task: CheckSquare2,
  doer: Bot,
};

/** The colour each kind carries, defined on `.chain-page` in styles/chains.css. */
export const KIND_VAR: Record<NodeKind, string> = {
  workspace: 'var(--chain-ws)',
  document: 'var(--chain-kb)',
  lessons: 'var(--chain-lesson)',
  'project-docs': 'var(--chain-files)',
  persona: 'var(--chain-persona)',
  project: 'var(--chain-project)',
  recall: 'var(--chain-recall)',
  inject: 'var(--chain-inject)',
  chain: 'var(--chain-recall)',
  task: 'var(--chain-task)',
  doer: 'var(--chain-inject)',
};

/** Drag-and-drop payload type from the palette to the canvas. */
export const PALETTE_MIME = 'application/x-so-chain-node';

export interface PaletteDrop {
  kind: NodeKind;
  ref?: string;
  /** A document's display name, kept on the node. */
  name?: string;
}
