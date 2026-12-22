import { Eye, X } from 'lucide-react';
import { viewer } from '../api/client';
import { useViewer } from '../lib/useViewer';
import { Button } from './ui/primitives';
import { agentLabel } from './ViewerMenu';

/**
 * Global strip shown for the whole time a preview is active. Every write control
 * is disabled while it is up; this is the one place that says why.
 */
export function PreviewBanner() {
  const active = useViewer();
  if (!active) return null;
  return (
    <div className="preview-banner" role="status">
      <Eye size={14} strokeWidth={1.75} aria-hidden />
      <span>
        Previewing as <strong>{agentLabel(active)}</strong>. Read-only: you see what this agent can
        read, and the details pane says why.
      </span>
      <Button size="sm" icon={X} onClick={() => viewer.set('')}>
        Exit preview
      </Button>
    </div>
  );
}
