import type { MemoryItem, Sharing, SharingSpec } from '../api/types';
import { TIER_LABEL, principalLabel } from '../lib/access';
import { SharingEditor } from './SharingEditor';
import { Chip } from './ui/primitives';

/**
 * Who can read one memory and whether the viewer may change it: the matched ACL
 * rule, the effective tier, the reader list, and the sharing editor. Shared by the
 * notes inspector and the conversations detail so both read the same wording.
 */
export function AccessPanel(props: {
  note: MemoryItem;
  onShare: (spec: SharingSpec) => Promise<void>;
  readOnly?: boolean;
}) {
  const { note } = props;
  return (
    <>
      <Block title="Access">
        <p className="access-rule">
          <span className="access-chip">{note.access.rule}</span>
          <span className="dim">
            {TIER_LABEL[note.sharing.tier]}
            {note.sharing.explicit ? '' : ' (inferred)'}
          </span>
        </p>
        <p className="dim">{note.access.reason}</p>
        <SharingList sharing={note.sharing} />
      </Block>

      <Block title="Sharing">
        {note.sharingEditable && !props.readOnly ? (
          <SharingEditor note={note} onSave={props.onShare} />
        ) : (
          <p className="dim-faint">
            {props.readOnly
              ? 'Previewing another agent: sharing cannot be changed.'
              : (note.sharingNote ?? 'You cannot change who can read this memory.')}
          </p>
        )}
      </Block>
    </>
  );
}

function Block(props: { title: string; children: React.ReactNode }) {
  return (
    <section className="side-block">
      <h3>{props.title}</h3>
      {props.children}
    </section>
  );
}

/** Who can read this memory: the ACL fields that were set, then every reader label. */
function SharingList({ sharing }: { sharing: Sharing }) {
  const fields: Array<[string, string[]]> = [
    ['Team labels', sharing.scopeTags],
    ['Agents', sharing.allowAgents],
    ['Users', sharing.allowUsers],
    ['Roles', sharing.allowRoles],
    ['Task', sharing.taskId ? [sharing.taskId] : []],
  ];
  const set = fields.filter(([, v]) => v.length > 0);
  return (
    <>
      {set.length > 0 ? (
        <dl className="meta access-fields">
          {set.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v.join(', ')}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <p className="dim-faint access-readers-title">Readable by</p>
      <div className="chips">
        {sharing.principals.length === 0 ? (
          <span className="dim-faint">Nobody</span>
        ) : (
          sharing.principals.map((p) => <Chip key={p}>{principalLabel(p)}</Chip>)
        )}
      </div>
    </>
  );
}
