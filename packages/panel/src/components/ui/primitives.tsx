import type { LucideIcon } from 'lucide-react';
import {
  Button as ShineoutButton,
  Card as ShineoutCard,
  Empty,
  Radio,
  Skeleton as ShineoutSkeleton,
  Tag as ShineoutTag,
} from 'shineout';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Tip } from './tip';

type Variant = 'default' | 'primary' | 'ghost' | 'danger';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: 'sm' | 'md';
  icon?: LucideIcon;
  /** Filled red instead of outlined; for the button that confirms a destructive action. */
  solid?: boolean;
}

const BUTTON_LOOK = {
  default: { type: 'default' },
  primary: { type: 'primary' },
  ghost: { type: 'secondary', mode: 'text' },
  danger: { type: 'danger', mode: 'outline' },
} as const;

/** The one button. Variants carry intent; nothing else sets button colours. */
export function Button({
  variant = 'default',
  size = 'md',
  icon: Icon,
  className,
  children,
  type = 'button',
  disabled,
  onClick,
  title,
  solid,
  ...rest
}: ButtonProps) {
  return (
    <Tip tip={title}>
      <ShineoutButton
        {...(solid && variant === 'danger' ? { type: 'danger' as const } : BUTTON_LOOK[variant])}
        size={size === 'sm' ? 'small' : 'default'}
        htmlType={type}
        disabled={disabled}
        className={[
          'so-btn',
          solid && variant === 'danger' ? 'so-btn-solid' : `so-btn-${variant}`,
          className,
        ]
          .filter(Boolean)
          .join(' ')}
        onClick={onClick as never}
        {...(rest['aria-label'] ? { 'aria-label': rest['aria-label'] } : {})}
      >
        {Icon ? <Icon size={size === 'sm' ? 14 : 16} strokeWidth={1.75} aria-hidden /> : null}
        {children}
      </ShineoutButton>
    </Tip>
  );
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  /** Required: an icon-only control needs an accessible name. */
  label: string;
  size?: number;
  active?: boolean;
}

export function IconButton({
  icon: Icon,
  label,
  size = 16,
  active,
  className,
  type = 'button',
  disabled,
  onClick,
}: IconButtonProps) {
  return (
    <Tip tip={label}>
      <ShineoutButton
        type="secondary"
        mode="text"
        shape="square"
        htmlType={type}
        disabled={disabled}
        aria-label={label}
        className={['so-icon-btn', active ? 'on' : '', className].filter(Boolean).join(' ')}
        onClick={onClick as never}
      >
        <Icon size={size} strokeWidth={1.75} aria-hidden />
      </ShineoutButton>
    </Tip>
  );
}

type Tone = 'neutral' | 'knowledge' | 'episodic' | 'accent' | 'warning' | 'danger';

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return (
    <ShineoutTag className={`so-badge so-badge-${tone}`} mode="fill" color="default">
      {children}
    </ShineoutTag>
  );
}

export function Chip(props: { children: ReactNode; active?: boolean; onClick?: () => void }) {
  return (
    <ShineoutTag
      className={props.active ? 'so-chip on' : 'so-chip'}
      mode={props.active ? 'fill' : 'outline'}
      color={props.active ? 'info' : 'default'}
      onClick={props.onClick ? () => props.onClick?.() : undefined}
    >
      {props.children}
    </ShineoutTag>
  );
}

/** Segmented control: a small set of mutually exclusive options. */
export function Segmented<T extends string>(props: {
  value: T;
  onChange: (v: T) => void;
  options: ReadonlyArray<{ value: T; label: string; disabled?: boolean }>;
  label: string;
}) {
  return (
    <div className="so-segmented" role="radiogroup" aria-label={props.label}>
      <Radio.Group<{ value: T; label: string; disabled?: boolean }, T>
        button
        data={[...props.options]}
        keygen="value"
        format="value"
        renderItem="label"
        value={props.value}
        disabled={(o) => Boolean(o.disabled)}
        onChange={(v) => props.onChange(v)}
      />
    </div>
  );
}

export function PageHeader(props: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-header">
      <div>
        <h1>{props.title}</h1>
        {props.subtitle ? <p className="page-header-sub">{props.subtitle}</p> : null}
      </div>
      {props.actions ? <div className="page-header-actions">{props.actions}</div> : null}
    </header>
  );
}

export function Card(props: { title?: string; children: ReactNode; className?: string }) {
  return (
    <ShineoutCard className={['so-card', props.className].filter(Boolean).join(' ')} shadow={false}>
      {props.title ? (
        <ShineoutCard.Header>
          <h2 className="card-title">{props.title}</h2>
        </ShineoutCard.Header>
      ) : null}
      <ShineoutCard.Body>{props.children}</ShineoutCard.Body>
    </ShineoutCard>
  );
}

export function EmptyState(props: {
  icon?: LucideIcon;
  title: string;
  hint?: ReactNode;
  action?: ReactNode;
}) {
  const Icon = props.icon;
  return (
    <div className="so-empty">
      <Empty
        icon={Icon ? <Icon size={28} strokeWidth={1.4} aria-hidden /> : undefined}
        description={
          <div className="so-empty-text">
            <h2>{props.title}</h2>
            {props.hint ? <p>{props.hint}</p> : null}
          </div>
        }
      />
      {props.action}
    </div>
  );
}

export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div aria-hidden>
      <ShineoutSkeleton
        loading
        animation
        text={{
          rows: lines,
          width: Array.from({ length: lines }, (_, i) => `${88 - ((i * 17) % 40)}%`),
        }}
      />
    </div>
  );
}
