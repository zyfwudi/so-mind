import { FileUp } from 'lucide-react';
import { Modal } from 'shineout';
import { useState } from 'react';
import { Button, Segmented } from './ui/primitives';
import { CheckField, FileDrop, TextArea, TextInput } from './ui/fields';

export const MAX_FILE_BYTES = 4 * 1024 * 1024;

export interface ImportDoc {
  name: string;
  content: string;
}

type Mode = 'files' | 'paste';

/**
 * The one way in for outside text: pick or drop files, or paste. Off by default, the
 * result lands as notes only this panel shows; ticking the box is what makes it part
 * of what agents recall.
 */
export function ImportDialog(props: {
  /**
   * Ask whether the import joins the knowledge line (notes page). Without it everything
   * goes straight in, which is what importing on the knowledge page means.
   */
  choice: boolean;
  /** Files already in hand, e.g. dropped on the page. */
  initialFiles?: File[];
  busy: boolean;
  onCancel: () => void;
  onImport: (docs: ImportDoc[], addToKnowledge: boolean) => void;
  onError: (message: string) => void;
}) {
  const [mode, setMode] = useState<Mode>('files');
  const [files, setFiles] = useState<File[]>(props.initialFiles ?? []);
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [add, setAdd] = useState(!props.choice);

  function take(picked: File[]) {
    if (picked.length === 0) return;
    const big = picked.find((f) => f.size > MAX_FILE_BYTES);
    if (big) return props.onError(`${big.name} is over ${MAX_FILE_BYTES / 1024 / 1024} MB`);
    setFiles((cur) => [...cur.filter((c) => !picked.some((p) => p.name === c.name)), ...picked]);
  }

  async function submit() {
    const docs: ImportDoc[] =
      mode === 'files'
        ? await Promise.all(files.map(async (f) => ({ name: f.name, content: await f.text() })))
        : [{ name: name.trim() || 'untitled', content: text }];
    props.onImport(docs, add);
  }

  const ready = mode === 'files' ? files.length > 0 : text.trim().length > 0;

  return (
    <Modal
      visible
      title={props.choice ? 'Import notes' : 'Import documents'}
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
          <Button variant="primary" disabled={props.busy || !ready} onClick={() => void submit()}>
            {props.busy ? 'Importing…' : 'Import'}
          </Button>
        </>
      }
    >
      <div className="import-dialog stack">
        <div className="import-head">
          <Segmented<Mode>
            label="Import method"
            value={mode}
            onChange={setMode}
            options={[
              { value: 'files', label: 'Files' },
              { value: 'paste', label: 'Paste text' },
            ]}
          />
        </div>

        {mode === 'files' ? (
          <>
            <FileDrop
              accept=".md,.markdown,.txt,.text,text/*"
              multiple
              onFiles={(picked) => take(picked)}
            >
              <div className="dropzone">
                <FileUp size={22} strokeWidth={1.5} aria-hidden />
                <strong>Drop markdown or text files here</strong>
                <span className="dim">
                  or click to choose · up to {MAX_FILE_BYTES / 1024 / 1024} MB each
                </span>
              </div>
            </FileDrop>
            {files.length > 0 ? (
              <ul className="import-files">
                {files.map((f) => (
                  <li key={f.name}>
                    <span>{f.name}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setFiles((cur) => cur.filter((c) => c !== f))}
                    >
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : (
          <div className="stack">
            <TextInput
              aria-label="Document name"
              placeholder="Name, e.g. onboarding.md"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <TextArea
              aria-label="Document text"
              rows={8}
              placeholder="Paste markdown or plain text…"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </div>
        )}

        {props.choice ? (
          <CheckField className="import-choice" checked={add} onChange={setAdd}>
            <span>
              <strong>Add to the knowledge line</strong>
              <span className="dim">
                {add
                  ? 'Agents can recall it alongside their own conversations.'
                  : 'Kept as a note in this panel. Agents will not recall it until you add it.'}
              </span>
            </span>
          </CheckField>
        ) : (
          <p className="dim">
            Imported documents join the knowledge line. Agents can recall them alongside their own
            conversations. A file with the same name replaces its older version.
          </p>
        )}
      </div>
    </Modal>
  );
}
