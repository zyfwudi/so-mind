export interface AuditEntry {
  operation: string;
  entityId: string;
  timestamp: string;
  actor: string;
  details?: Record<string, unknown>;
}

export type AuditSink = (entry: AuditEntry) => void | Promise<void>;

let _sink: AuditSink = () => {};

export function setAuditSink(sink: AuditSink): void {
  _sink = sink;
}

export function recordAudit(
  operation: string,
  entityId: string,
  actor = 'system',
  details?: Record<string, unknown>,
): void | Promise<void> {
  return _sink({
    operation,
    entityId,
    timestamp: new Date().toISOString(),
    actor,
    details,
  });
}
