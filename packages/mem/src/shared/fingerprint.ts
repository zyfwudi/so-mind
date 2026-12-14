import { createHash } from 'node:crypto';

export function sha256Fingerprint(content: string, prefix: string): string {
  const normalized = content.trim().toLowerCase();
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  return `${prefix}${hash}`;
}
