import * as AD from '@radix-ui/react-alert-dialog';
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { Button } from './button';

interface Request {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Red confirm button for destructive actions (close room, remove member). */
  destructive?: boolean;
  /** Only an OK button. */
  alert?: boolean;
}

type Ask = (req: Request) => Promise<boolean>;

const DialogContext = createContext<Ask | null>(null);

/**
 * Apple-style alert dialogs in place of window.confirm / window.alert: a dimmed backdrop and a
 * centered sheet with the default action on the right. Provide once near the app root.
 */
export function DialogProvider({ children }: { children: ReactNode }) {
  const [req, setReq] = useState<Request | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const ask = useCallback<Ask>((next) => {
    resolver.current?.(false);
    setReq(next);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const finish = (ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    setReq(null);
  };

  return (
    <DialogContext.Provider value={ask}>
      {children}
      <AD.Root open={req !== null} onOpenChange={(open) => !open && finish(false)}>
        <AD.Portal>
          <AD.Overlay className="fixed inset-0 z-50 animate-fade-in bg-black/25 dark:bg-black/50" />
          <AD.Content
            className="fixed top-1/2 left-1/2 z-50 w-[min(26rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 animate-pop-in rounded-panel bg-elevated p-5 shadow-pop outline-none"
            onEscapeKeyDown={() => finish(false)}
          >
            <AD.Title className="text-[15px] font-semibold tracking-[-0.01em] text-label">
              {req?.title}
            </AD.Title>
            {req?.message ? (
              <AD.Description className="mt-2 text-[13px] leading-relaxed whitespace-pre-line text-label-2">
                {req.message}
              </AD.Description>
            ) : (
              <AD.Description className="sr-only">{req?.title}</AD.Description>
            )}
            <div className="mt-5 flex justify-end gap-2">
              {!req?.alert && (
                <AD.Cancel asChild>
                  <Button variant="secondary" onClick={() => finish(false)}>
                    {req?.cancelLabel ?? '取消'}
                  </Button>
                </AD.Cancel>
              )}
              <AD.Action asChild>
                <Button
                  variant={req?.destructive ? 'destructive' : 'primary'}
                  className={req?.destructive ? '!bg-red !text-white hover:!bg-red/90' : undefined}
                  onClick={() => finish(true)}
                >
                  {req?.confirmLabel ?? (req?.alert ? '好' : '确定')}
                </Button>
              </AD.Action>
            </div>
          </AD.Content>
        </AD.Portal>
      </AD.Root>
    </DialogContext.Provider>
  );
}

/** Ask the user to confirm; resolves false when they cancel or dismiss. */
export function useConfirm(): Ask {
  const ask = useContext(DialogContext);
  if (!ask) throw new Error('useConfirm needs a DialogProvider');
  return ask;
}

/** Show a message with a single OK button. */
export function useAlert(): (title: string, message?: string) => Promise<void> {
  const ask = useConfirm();
  return useCallback(
    async (title: string, message?: string) => {
      await ask({ title, message, alert: true });
    },
    [ask],
  );
}
