import { Modal } from 'shineout';
import { useState } from 'react';
import { TextArea } from './ui/fields';
import { Button } from './ui/primitives';

/**
 * Write or edit a profile: text about you that agents should always have. It is kept as
 * written; automatic forgetting and the distilled persona both leave it alone.
 */
export function ProfileDialog(props: {
  /** Present when editing an existing profile. */
  initial?: string;
  /** Replaces the profile wording, so the same editor serves other pinned texts (a project description). */
  copy?: { title: string; hint: string; placeholder: string; label: string };
  busy: boolean;
  onSave: (content: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(props.initial ?? '');
  const editing = props.initial !== undefined;
  const title = props.copy?.title ?? (editing ? 'Edit profile' : 'New profile');

  return (
    <Modal
      visible
      title={title}
      width={560}
      maskCloseAble={!props.busy}
      esc={!props.busy}
      hideClose={props.busy}
      destroy
      onClose={props.onCancel}
      footer={
        <>
          <Button variant="ghost" disabled={props.busy} onClick={props.onCancel}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={props.busy || text.trim().length === 0}
            onClick={() => props.onSave(text)}
          >
            {props.busy ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="stack">
        <p className="dim">
          {props.copy?.hint ??
            'Write what agents should know about you: role, stack, preferences, how you like to work. It is kept exactly as written and is never rewritten or forgotten automatically.'}
        </p>
        <TextArea
          aria-label={props.copy?.label ?? 'Profile text'}
          className="profile-text"
          rows={12}
          placeholder={
            props.copy?.placeholder ??
            '## About me\n- I own the payments service\n- I prefer short answers'
          }
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </div>
    </Modal>
  );
}
