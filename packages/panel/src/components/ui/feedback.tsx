import { Message, Modal } from 'shineout';
import { type ReactNode, createContext, useCallback, useContext, useMemo, useState } from 'react';
import { Button } from './primitives';

type ToastTone = 'success' | 'error' | 'info';

interface ConfirmOptions {
  title: string;
  body?: ReactNode;
  confirmLabel?: string;
  /** Styles the confirm button as destructive. */
  danger?: boolean;
}

interface Feedback {
  toast: (tone: ToastTone, text: string) => void;
  /** Resolves true on confirm, false on cancel / Escape / backdrop. */
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
}

const Ctx = createContext<Feedback | null>(null);

export function useFeedback(): Feedback {
  const v = useContext(Ctx);
  if (!v) throw new Error('useFeedback must be used inside <FeedbackProvider>');
  return v;
}

const TOAST_SECONDS = 4.2;

Message.setOptions({ position: 'bottom-right' });

/** Mount once near the root. Replaces `window.confirm` and inline error banners. */
export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [asking, setAsking] = useState<(ConfirmOptions & { done: (ok: boolean) => void }) | null>(
    null,
  );

  const toast = useCallback((tone: ToastTone, text: string) => {
    void Message[tone](text, TOAST_SECONDS);
  }, []);

  const confirm = useCallback(
    (opts: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        setAsking({ ...opts, done: resolve });
      }),
    [],
  );

  const value = useMemo(() => ({ toast, confirm }), [toast, confirm]);

  const close = (ok: boolean) => {
    asking?.done(ok);
    setAsking(null);
  };

  return (
    <Ctx.Provider value={value}>
      {children}
      <Modal
        visible={asking !== null}
        title={asking?.title}
        width={420}
        maskCloseAble
        esc
        destroy
        onClose={() => close(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button
              variant={asking?.danger ? 'danger' : 'primary'}
              solid={asking?.danger}
              onClick={() => close(true)}
            >
              {asking?.confirmLabel ?? 'Confirm'}
            </Button>
          </>
        }
      >
        {asking?.body}
      </Modal>
    </Ctx.Provider>
  );
}
