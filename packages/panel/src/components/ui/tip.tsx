import { Tooltip } from 'shineout';
import type { ReactElement, ReactNode } from 'react';

/**
 * Hover hint. Replaces the browser's native `title` bubble so every tooltip looks the same.
 * Renders the child untouched when there is nothing to say, so call sites can pass `undefined`.
 */
export function Tip({ tip, children }: { tip?: ReactNode; children: ReactElement }) {
  if (tip === undefined || tip === null || tip === false || tip === '') return children;
  return (
    <Tooltip tip={tip} position="top">
      {children}
    </Tooltip>
  );
}
