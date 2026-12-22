import { Trash2, Unlink } from 'lucide-react';
import type { ReactNode } from 'react';
import type { InjectionSettings } from '../../api/types';
import {
  type ChainEdge,
  type ChainNode,
  KIND_META,
  isWholeKind,
  modeOfNode,
} from '../../lib/chain/graph';
import type { DocumentOption, WorkspaceOption } from '../../lib/chain/plan';
import type { NodeRun } from '../../lib/chain/read';
import { Badge, Button } from '../ui/primitives';
import { SelectField } from '../ui/select';
import { KIND_ICON } from './kinds';
import { InjectFields, LayerPicker, ModeField, RecallFields, SectionPicker } from './ReadFields';

export type NodePatch = Partial<
  Pick<ChainNode, 'ref' | 'layers' | 'name' | 'sections' | 'mode' | 'query' | 'k' | 'budget'>
>;

interface Props {
  node?: ChainNode;
  edge?: ChainEdge;
  edgeLabel?: string;
  workspaces: readonly WorkspaceOption[];
  documents: readonly DocumentOption[];
  /** What the agent follows now, from the saved injection setting. Undefined until it has loaded. */
  saved?: InjectionSettings | undefined;
  /** Save the injection setting so the agent follows it from the next turn. */
  onApplyMode: (kind: 'persona' | 'project', mode: 'inject' | 'recall') => void;
  applying: boolean;
  /** Shown when nothing is selected. */
  summary: ReactNode;
  issue?: string;
  run?: NodeRun;
  readOnly: boolean;
  onChangeNode: (id: string, patch: NodePatch) => void;
  onRemoveNode: (id: string) => void;
  onRemoveEdge: (id: string) => void;
}

/** Right column: the selected node's settings, or a summary of the chain when nothing is selected. */
export function ChainInspector(props: Props) {
  const { node, edge } = props;

  if (edge) {
    return (
      <aside className="chain-inspector" aria-label="Link details">
        <header className="chain-insp-head">
          <h2>Link</h2>
        </header>
        <div className="chain-insp-body stack">
          <p className="dim">{props.edgeLabel}</p>
          <Button
            variant="danger"
            size="sm"
            icon={Unlink}
            disabled={props.readOnly}
            onClick={() => props.onRemoveEdge(edge.id)}
          >
            Remove link
          </Button>
        </div>
      </aside>
    );
  }

  if (!node) {
    return (
      <aside className="chain-inspector" aria-label="Chain summary">
        <header className="chain-insp-head">
          <h2>This chain</h2>
        </header>
        <div className="chain-insp-body stack">
          {props.summary}
          <p className="dim-faint chain-note">
            The chain is saved in this browser. Trying a recall changes nothing.
          </p>
        </div>
      </aside>
    );
  }

  const meta = KIND_META[node.kind];
  const Icon = KIND_ICON[node.kind];
  const patch = (p: NodePatch) => props.onChangeNode(node.id, p);

  return (
    <aside className="chain-inspector" aria-label={`${meta.label} settings`}>
      <header className={`chain-insp-head k-${node.kind}`}>
        <span className="chain-insp-icon">
          <Icon size={15} strokeWidth={2} aria-hidden />
        </span>
        <h2>{meta.label}</h2>
        <Badge>{meta.category}</Badge>
      </header>
      <div className="chain-insp-body stack">
        <p className="dim">{meta.hint}</p>

        {node.kind === 'workspace' ? (
          <>
            <div className="chain-field">
              <span>Project</span>
              <SelectField
                label="Project"
                value={node.ref ?? ''}
                placeholder="Choose a project…"
                disabled={props.readOnly}
                options={props.workspaces.map((w) => ({
                  value: w.key,
                  label: `${w.label} (${w.sessions})`,
                }))}
                onChange={(v) => patch({ ref: v })}
              />
            </div>
            <LayerPicker layers={node.layers} readOnly={props.readOnly} onChange={patch} />
          </>
        ) : null}

        {node.kind === 'document' ? (
          <>
            <div className="chain-field">
              <span>Document</span>
              <SelectField
                label="Document"
                value={node.ref ?? ''}
                placeholder="Choose a document…"
                disabled={props.readOnly}
                options={props.documents.map((d) => ({
                  value: d.docId,
                  label: `${d.name}${d.sections > 1 ? ` (${d.sections} sections)` : ''}`,
                }))}
                onChange={(v) => {
                  const d = props.documents.find((x) => x.docId === v);
                  patch({ ref: v, name: d?.name, sections: undefined });
                }}
              />
            </div>
            {node.ref ? (
              <SectionPicker
                key={node.ref}
                docId={node.ref}
                documents={props.documents}
                selected={node.sections}
                readOnly={props.readOnly}
                onChange={patch}
              />
            ) : null}
          </>
        ) : null}

        {isWholeKind(node.kind) ? (
          <ModeField
            mode={modeOfNode(node)}
            saved={props.saved?.[node.kind]}
            what={node.kind === 'persona' ? 'your persona' : 'the project description'}
            readOnly={props.readOnly}
            saving={props.applying}
            onChange={(mode) => patch({ mode })}
            onApply={() => props.onApplyMode(node.kind as 'persona' | 'project', modeOfNode(node))}
          />
        ) : null}

        {node.kind === 'project' || node.kind === 'project-docs' ? (
          <div className="chain-field">
            <span>Project</span>
            <SelectField
              label="Project"
              value={node.ref ?? ''}
              placeholder="Choose a project…"
              disabled={props.readOnly}
              options={props.workspaces
                .filter((w) => w.key)
                .map((w) => ({ value: w.key, label: w.label }))}
              onChange={(v) => patch({ ref: v })}
            />
          </div>
        ) : null}

        {node.kind === 'recall' ? (
          <RecallFields node={node} readOnly={props.readOnly} onChange={patch} />
        ) : null}

        {node.kind === 'inject' ? (
          <InjectFields node={node} readOnly={props.readOnly} onChange={patch} />
        ) : null}

        {props.issue ? <p className="chain-issue">{props.issue}</p> : null}
        {props.run?.message ? (
          <p className={props.run.state === 'error' ? 'chain-issue' : 'dim'}>{props.run.message}</p>
        ) : null}

        <Button
          variant="danger"
          size="sm"
          icon={Trash2}
          disabled={props.readOnly}
          onClick={() => props.onRemoveNode(node.id)}
        >
          Remove node
        </Button>
      </div>
    </aside>
  );
}
