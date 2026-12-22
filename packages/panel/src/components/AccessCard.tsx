import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { AccessOverview, WriteAction } from '../api/types';
import { ACTION_LABEL, TIER_LABEL, capabilityLabel } from '../lib/access';
import { errMsg } from '../lib/format';
import { Table } from 'shineout';
import { Badge, Card, Skeleton } from './ui/primitives';
import { Tip } from './ui/tip';

type State =
  | { state: 'loading' }
  | { state: 'error'; reason: string }
  | { state: 'ready'; data: AccessOverview };

const ACTIONS: WriteAction[] = [
  'write-team-tag',
  'set-visibility',
  'edit-restricted',
  'delete',
  'manage-members',
];

/** Who this panel acts as, what that identity may do, and the rules behind it. */
export function AccessCard() {
  const [s, setS] = useState<State>({ state: 'loading' });

  useEffect(() => {
    let cancelled = false;
    api
      .access()
      .then((data) => !cancelled && setS({ state: 'ready', data }))
      .catch((e) => !cancelled && setS({ state: 'error', reason: errMsg(e) }));
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <Card title="Identity and permissions">
      {s.state === 'loading' ? <Skeleton lines={3} /> : null}
      {s.state === 'error' ? (
        <p className="dim">Could not load access details: {s.reason}</p>
      ) : null}
      {s.state === 'ready' ? <AccessBody data={s.data} /> : null}
    </Card>
  );
}

function AccessBody({ data }: { data: AccessOverview }) {
  const roleNames = Object.keys(data.matrix);
  return (
    <div className="access-card">
      <dl className="meta settings-meta">
        <div>
          <dt>Person</dt>
          <dd>{data.userId}</dd>
        </div>
        <div>
          <dt>This panel as agent</dt>
          <dd>{data.agentId}</dd>
        </div>
        <div>
          <dt>Roles</dt>
          <dd>{data.roles.length > 0 ? data.roles.join(', ') : 'None'}</dd>
        </div>
        <div>
          <dt>Team memberships</dt>
          <dd>{data.memberships.length > 0 ? data.memberships.join(', ') : 'None'}</dd>
        </div>
      </dl>

      {data.singleMachine ? (
        <p className="dim access-note">
          No roles are assigned, so this machine runs in single-user mode: every action below is
          allowed. The role matrix only applies once roles are assigned.
        </p>
      ) : null}

      <h3 className="access-heading">What you can do</h3>
      <ul className="access-perms">
        {ACTIONS.map((a) => {
          const d = data.permissions[a];
          return (
            <Tip key={a} tip={d.reason}>
              <li>
                <span>{ACTION_LABEL[a]}</span>
                <Badge tone={d.allowed ? 'neutral' : 'danger'}>
                  {d.allowed ? 'Allowed' : 'Denied'}
                </Badge>
              </li>
            </Tip>
          );
        })}
      </ul>

      <h3 className="access-heading">Who can read a memory</h3>
      <dl className="access-tiers">
        {data.tiers.map((t) => (
          <div key={t.id}>
            <dt>{TIER_LABEL[t.id]}</dt>
            <dd>{t.summary}</dd>
          </div>
        ))}
      </dl>

      <h3 className="access-heading">Role matrix</h3>
      <div className="access-matrix-wrap">
        <Table<{ action: WriteAction }, never>
          className="access-matrix"
          size="small"
          bordered={false}
          keygen="action"
          data={ACTIONS.map((action) => ({ action }))}
          columns={[
            { title: 'Action', width: 200, render: (row) => ACTION_LABEL[row.action] },
            ...roleNames.map((r) => ({
              title: r,
              render: (row: { action: WriteAction }) =>
                capabilityLabel(data.matrix[r]?.[row.action] ?? false),
            })),
          ]}
        />
      </div>
    </div>
  );
}
