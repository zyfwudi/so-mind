import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ChatSettingsView } from '../api/types';
import { errMsg } from '../lib/format';
import { useFeedback } from './ui/feedback';
import { Button, Card, Segmented } from './ui/primitives';
import { NumberInput, TextInput } from './ui/fields';

/** AI distillation: on/off, model and the global max_tokens ceiling. */
export function ChatSettingsCard() {
  const { toast } = useFeedback();
  const [view, setView] = useState<ChatSettingsView | null>(null);
  const [error, setError] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [model, setModel] = useState('');
  const [maxTokens, setMaxTokens] = useState('');
  const [saving, setSaving] = useState(false);

  const apply = useCallback((v: ChatSettingsView) => {
    setView(v);
    // The form edits what is stored; an environment override shows up as a locked field.
    setEnabled(v.locked.enabled ? v.effective.enabled : v.stored.enabled);
    setModel(v.locked.model ? v.effective.model : v.stored.model);
    setMaxTokens(String(v.stored.maxTokens));
  }, []);

  useEffect(() => {
    api.chatSettings().then(apply, (e) => setError(errMsg(e)));
  }, [apply]);

  if (error) {
    return (
      <Card title="AI distillation">
        <p className="dim">{error}</p>
      </Card>
    );
  }
  if (!view) {
    return (
      <Card title="AI distillation">
        <p className="dim">Loading…</p>
      </Card>
    );
  }

  const { locked, limits } = view;
  const tokens = Number(maxTokens);
  const tokensOk =
    Number.isInteger(tokens) && tokens >= limits.maxTokensMin && tokens <= limits.maxTokensMax;
  const modelOk = model.trim().length > 0;

  async function save() {
    if (!view) return;
    setSaving(true);
    try {
      apply(await api.saveChatSettings({ enabled, model: model.trim(), maxTokens: tokens }));
      toast('success', 'Saved. Running servers pick it up on restart.');
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card title="AI distillation">
      <p className="dim settings-lede">
        Turns conversations into facts, beliefs and profiles through the internal gateway. A hook
        picks up a change on its next event. A running server or proxy needs a restart.
      </p>
      <div className="stack">
        <div className="settings-line">
          <div>
            <strong>Enabled</strong>
            <p className="dim">
              {locked.enabled
                ? 'Set by SO_MIND_CHAT or SO_MIND_PROFILE in the environment.'
                : 'Off by default.'}
            </p>
          </div>
          <Segmented<'on' | 'off'>
            label="AI distillation"
            value={enabled ? 'on' : 'off'}
            onChange={(v) => setEnabled(v === 'on')}
            options={[
              { value: 'on', label: 'On', disabled: locked.enabled },
              { value: 'off', label: 'Off', disabled: locked.enabled },
            ]}
          />
        </div>
        <div className="settings-field">
          <strong>Model</strong>
          <TextInput
            aria-label="Model"
            value={model}
            disabled={locked.model}
            onChange={(e) => setModel(e.target.value)}
          />
          {locked.model ? (
            <span className="dim">Set by SO_MIND_CHAT_MODEL in the environment.</span>
          ) : null}
        </div>
        <div className="settings-field">
          <strong>Max output tokens</strong>
          <NumberInput
            aria-label="Max output tokens"
            type="number"
            inputMode="numeric"
            min={limits.maxTokensMin}
            max={limits.maxTokensMax}
            step={256}
            value={maxTokens}
            onChange={(e) => setMaxTokens(e.target.value)}
          />
          <span className="dim">
            A ceiling, not a target. {limits.maxTokensMin} to {limits.maxTokensMax}. Too low cuts
            the JSON reply off and the step quietly falls back to rules.
          </span>
        </div>
      </div>
      <div className="row settings-actions">
        <Button
          variant="primary"
          disabled={saving || !tokensOk || !modelOk}
          onClick={() => void save()}
        >
          Save
        </Button>
      </div>
    </Card>
  );
}
