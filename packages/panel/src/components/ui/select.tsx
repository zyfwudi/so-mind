import { Select } from 'shineout';
import type { ReactNode } from 'react';

export interface SelectOption {
  value: string;
  label: ReactNode;
  disabled?: boolean;
}

export interface SelectGroup {
  label: string;
  options: SelectOption[];
}

interface Item extends SelectOption {
  group?: string;
}

interface Props {
  value: string;
  onChange: (value: string) => void;
  /** Flat options. Use `groups` for the old `<optgroup>` layout; both may be given. */
  options?: readonly SelectOption[];
  groups?: readonly SelectGroup[];
  /** Shown while `value` matches no option (the old disabled "Choose…" entry). */
  placeholder?: string;
  disabled?: boolean;
  label?: string;
  id?: string;
  width?: number | string;
  size?: 'small' | 'default' | 'large';
  /** Lets the user go back to "nothing chosen" (value ''). */
  clearable?: boolean;
  /** Typing a value that is not in the list picks it (a path with suggestions, like a datalist). */
  creatable?: boolean;
}

// shineout treats an empty value as "nothing selected", so a real '' option ("No project")
// travels as a sentinel and is mapped back at the edge.
const EMPTY = '__so-empty__';
const enc = (v: string) => (v === '' ? EMPTY : v);
const dec = (v: string) => (v === EMPTY ? '' : v);

/** The one dropdown. Same shape as a native `<select>`: string in, string out, '' means unset. */
export function SelectField(props: Props) {
  const data: Item[] = [
    ...(props.options ?? []),
    ...(props.groups ?? []).flatMap((g) => g.options.map((o) => ({ ...o, group: g.label }))),
  ].map((o) => ({ ...o, value: enc(o.value) }));
  const grouped = (props.groups?.length ?? 0) > 0;

  return (
    <Select<Item, string>
      className="so-select"
      aria-label={props.label}
      data={data}
      keygen="value"
      format="value"
      value={enc(props.value)}
      placeholder={props.placeholder}
      // shineout's `disabled` is either the whole control or a per-option predicate.
      disabled={props.disabled ? true : (d: Item) => Boolean(d.disabled)}
      clearable={props.clearable}
      size={props.size}
      width={props.width ?? '100%'}
      renderItem={(d) => d.label}
      // Ungrouped entries sort first, then each group in the order given.
      groupBy={grouped ? (d) => d.group ?? '' : undefined}
      {...(props.creatable ? { onCreate: (text: string) => text.trim(), onFilter: () => {} } : {})}
      onChange={(v) => props.onChange(dec(v ?? ''))}
    />
  );
}
