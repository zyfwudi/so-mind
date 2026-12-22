import { Checkbox as SoCheckbox, Input as SoInput, Textarea as SoTextarea, Upload } from 'shineout';
import type { ChangeEvent, CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { Tip } from './tip';

/*
 * Thin wrappers that keep the native call shape (`onChange(e)`, `e.target.value`) so a page
 * swaps `<input>` for `<TextInput>` without touching its handler. shineout hands the value
 * itself to `onChange`; these rebuild just enough of an event for callers that only read
 * `e.target.value` / `e.target.checked`.
 */
const asEvent = <T,>(value: T) =>
  ({ target: { value, checked: value } }) as unknown as ChangeEvent<never>;

interface TextProps {
  value?: string;
  onChange?: (e: ChangeEvent<HTMLInputElement>) => void;
  placeholder?: string;
  disabled?: boolean;
  readOnly?: boolean;
  maxLength?: number;
  autoFocus?: boolean;
  type?: 'text' | 'password' | 'search';
  id?: string;
  name?: string;
  className?: string;
  width?: number | string;
  size?: 'small' | 'default' | 'large';
  'aria-label'?: string;
  list?: string;
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
  onBlur?: () => void;
  clearable?: boolean;
  autoComplete?: string;
  inputMode?: 'numeric' | 'text' | 'decimal';
  title?: string;
}

/** Single-line text. `type="password"` renders shineout's password field. */
export function TextInput({ type = 'text', onChange, width, className, ...rest }: TextProps) {
  const common = {
    ...rest,
    className: ['so-input', className].filter(Boolean).join(' '),
    ...(width !== undefined ? { width } : {}),
    onChange: (v: string | undefined) =>
      onChange?.(asEvent(v ?? '') as ChangeEvent<HTMLInputElement>),
  };
  return type === 'password' ? <SoInput.Password {...common} /> : <SoInput {...common} />;
}

interface NumberProps {
  value?: number | string;
  onChange?: (e: ChangeEvent<HTMLInputElement>) => void;
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  disabled?: boolean;
  width?: number | string;
  'aria-label'?: string;
  className?: string;
  title?: string;
  /** Native-only attributes, accepted so a call site can swap tags without edits. */
  type?: 'number';
  inputMode?: 'numeric' | 'decimal';
}

/** Number field; hands back the same string `e.target.value` the native one did. */
export function NumberInput({
  onChange,
  value,
  width,
  className,
  type: _t,
  inputMode: _m,
  ...rest
}: NumberProps) {
  return (
    <SoInput.Number
      {...rest}
      className={['so-input', className].filter(Boolean).join(' ')}
      {...(width !== undefined ? { width } : {})}
      hideArrow
      value={value === '' || value === undefined ? undefined : Number(value)}
      onChange={(v) =>
        onChange?.(
          asEvent(
            v === undefined || v === null || Number.isNaN(Number(v)) ? '' : String(v),
          ) as ChangeEvent<HTMLInputElement>,
        )
      }
    />
  );
}

interface AreaProps {
  value?: string;
  onChange?: (e: ChangeEvent<HTMLTextAreaElement>) => void;
  placeholder?: string;
  disabled?: boolean;
  rows?: number;
  className?: string;
  id?: string;
  'aria-label'?: string;
  onKeyDown?: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  spellCheck?: boolean;
}

/** Multi-line text, vertically resizable. */
export function TextArea({ onChange, rows = 3, className, ...rest }: AreaProps) {
  return (
    <SoTextarea
      {...rest}
      rows={rows}
      resize
      width="100%"
      className={['so-textarea', className].filter(Boolean).join(' ')}
      onChange={(v: string) => onChange?.(asEvent(v ?? '') as ChangeEvent<HTMLTextAreaElement>)}
    />
  );
}

interface CheckProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  children?: ReactNode;
  className?: string;
  style?: CSSProperties;
  title?: string;
  'aria-label'?: string;
}

/** Boolean checkbox. Unlike the native one it reports the new state, not an event. */
export function CheckField({ checked, onChange, disabled, children, title, ...rest }: CheckProps) {
  return (
    <Tip tip={title}>
      <span className="so-check-tip">
        <SoCheckbox
          {...rest}
          checked={checked}
          disabled={disabled}
          onChange={(_v: unknown, c: boolean) => onChange(c)}
        >
          {children}
        </SoCheckbox>
      </span>
    </Tip>
  );
}

interface DropProps {
  accept?: string;
  multiple?: boolean;
  disabled?: boolean;
  onFiles: (files: File[]) => void;
  children: ReactNode;
  className?: string;
}

/**
 * Click-or-drop file picker. shineout's Upload normally posts each file; here `request` hands the
 * `File` back to the caller and reports success, so nothing leaves the browser. The upload list is
 * left empty because the caller keeps its own list of picked files.
 */
export function FileDrop({ accept, multiple, disabled, onFiles, children, className }: DropProps) {
  return (
    <div className={['so-filedrop', className].filter(Boolean).join(' ')}>
      <Upload
        accept={accept}
        multiple={multiple}
        disabled={disabled}
        value={[]}
        onChange={() => {}}
        renderResult={() => null}
        request={(opts: { file: File; onLoad: (x: object) => void }) => {
          onFiles([opts.file]);
          opts.onLoad({ status: 200, response: '{}', responseText: '{}' });
        }}
      >
        <Upload.Dragger>{children}</Upload.Dragger>
      </Upload>
    </div>
  );
}
