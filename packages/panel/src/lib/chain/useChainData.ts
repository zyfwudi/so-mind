import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../api/client';
import type { ListMemoriesQuery, MemoryItem } from '../../api/types';
import { errMsg } from '../format';
import { listAll } from './load';
import { type DocumentOption, documentOptions, workspaceOptions } from './plan';

const list = (q: ListMemoriesQuery) => api.listMemories(q);

/** What the chain page offers to build from: the projects that have sessions, and the imported documents. */
export function useChainData(onError: (message: string) => void) {
  const [sessions, setSessions] = useState<MemoryItem[]>([]);
  const [docRows, setDocRows] = useState<MemoryItem[]>([]);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    try {
      const [s, d] = await Promise.all([
        listAll(list, { tracks: ['episodic'], layers: ['L0'] }),
        listAll(list, { tracks: ['knowledge'], collapse: 'sections' }),
      ]);
      setSessions(s);
      setDocRows(d);
    } catch (e) {
      onError(errMsg(e));
    } finally {
      setLoading(false);
    }
  }, [onError]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: load once; `reload` is stable
  useEffect(() => {
    void reload();
  }, []);

  const workspaces = useMemo(() => workspaceOptions(sessions), [sessions]);
  const documents: DocumentOption[] = useMemo(() => documentOptions(docRows), [docRows]);
  return { workspaces, documents, loading, reload };
}
