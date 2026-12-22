import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { type TaskStatus, agentIdentity, sched, schedToken, schedUser } from '../../api/sched';
import { Badge, Button, PageHeader, Skeleton } from '../../components/ui/primitives';
import { errMsg } from '../../lib/format';
import { TextInput } from '../../components/ui/fields';

export interface Loaded<T> {
  data?: T;
  error?: string;
  loading: boolean;
  reload: () => void;
}

/** Load once, and again on `reload()`. A stale response never overwrites a newer one. */
export function useLoad<T>(fn: () => Promise<T>): Loaded<T> {
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({
    loading: true,
  });
  const [tick, setTick] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `fn` is recreated each render; `tick` drives reloads
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    fn().then(
      (data) => live && setState({ data, loading: false }),
      (e) => live && setState({ error: errMsg(e), loading: false }),
    );
    return () => {
      live = false;
    };
  }, [tick]);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  return { ...state, reload };
}

const STATUS: Record<
  TaskStatus,
  { label: string; tone: 'neutral' | 'accent' | 'warning' | 'danger' }
> = {
  pending_confirm: { label: 'To confirm', tone: 'warning' },
  assigned: { label: 'Assigned', tone: 'accent' },
  claimed: { label: 'Claimed', tone: 'accent' },
  running: { label: 'Running', tone: 'accent' },
  done: { label: 'Done', tone: 'neutral' },
  rejected: { label: 'Rejected', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

export function StatusBadge({ status }: { status: TaskStatus }) {
  const s = STATUS[status];
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

/** Who the panel acts as, and the scheduler token. Kept apart from the memory panel's own token. */
function Connection({ onSaved }: { onSaved: () => void }) {
  const [user, setUser] = useState(schedUser.get());
  const [token, setToken] = useState(schedToken.get());
  const [self, setSelf] = useState('');
  useEffect(() => {
    void agentIdentity().then(
      (i) => setSelf(i.userId),
      () => setSelf(''),
    );
  }, []);
  return (
    <form
      className="sched-conn row"
      onSubmit={(e) => {
        e.preventDefault();
        schedUser.set(user.trim());
        schedToken.set(token.trim());
        onSaved();
      }}
    >
      <TextInput
        width={260}
        aria-label="Acting as"
        placeholder={self ? `Acting as ${self} (memory agent)` : 'Acting as (user id)'}
        value={user}
        onChange={(e) => setUser(e.target.value)}
      />
      <TextInput
        width={220}
        type="password"
        aria-label="Scheduler token"
        autoComplete="off"
        placeholder="Scheduler token (if set)"
        value={token}
        onChange={(e) => setToken(e.target.value)}
      />
      <Button type="submit" size="sm">
        Save
      </Button>
    </form>
  );
}

/** Page frame for every scheduler page: header, who-am-I, and a clear state when the service is down. */
export function SchedPage(props: {
  title: string;
  subtitle: ReactNode;
  actions?: ReactNode;
  load: Loaded<unknown>;
  children: ReactNode;
}) {
  const { load } = props;
  return (
    <div className="page sched">
      <PageHeader title={props.title} subtitle={props.subtitle} actions={props.actions} />
      <Connection onSaved={load.reload} />
      {load.error ? (
        <div className="sched-down" role="alert">
          <strong>Scheduler unavailable.</strong> {load.error}
          <p className="dim">
            Start it with <code>so-sched serve</code> (port 8790), or point{' '}
            <code>SO_SCHED_API</code> at it and restart the panel dev server.
          </p>
        </div>
      ) : load.loading && !load.data ? (
        <Skeleton lines={5} />
      ) : (
        props.children
      )}
    </div>
  );
}

export const when = (ms: number | null | undefined) =>
  ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '';

export { sched };
