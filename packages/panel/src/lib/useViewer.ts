import { useSyncExternalStore } from 'react';
import { viewer } from '../api/client';

/** The agent the panel is previewing as, or `''` when acting as itself. */
export function useViewer(): string {
  return useSyncExternalStore(viewer.subscribe, viewer.get);
}
