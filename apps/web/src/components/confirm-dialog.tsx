import { Button, Dialog, DialogContent, Input } from '@klang/ui';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { SafeTrans } from '../i18n/safe-trans.js';

/**
 * Confirming something that can't be undone (docs/00: every destructive action is
 * reversible or asks for confirmation).
 *
 * The button says what's going to happen —"Kick Ana"—, never "Accept". With
 * `typeToConfirm`, you also have to type something (the server's name when deleting it): for what
 * truly can't be undone, a careless click isn't enough.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  children,
  action,
  dangerous = true,
  typeToConfirm,
  pending = false,
  error,
  cancelLabel,
  onConfirm,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly children: ReactNode;
  readonly action: string;
  readonly dangerous?: boolean;
  readonly typeToConfirm?: string;
  readonly pending?: boolean;
  readonly error?: string | null;
  /**
   * What the "don't do it" button says, if "Cancel" could be confused with the action
   * (when cancelling a renewal: "Keep Pro").
   */
  readonly cancelLabel?: string;
  readonly onConfirm: () => void;
}) {
  const { t } = useTranslation(['people', 'common']);
  const [text, setText] = useState('');
  const valid = typeToConfirm === undefined || text.trim() === typeToConfirm;

  return (
    <Dialog
      open={open}
      onOpenChange={(value: boolean) => {
        if (!value) setText('');
        onOpenChange(value);
      }}
    >
      <DialogContent
        title={title}
        size="sm"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                onOpenChange(false);
              }}
            >
              {cancelLabel ?? t('common:actions.cancel')}
            </Button>
            <Button
              variant={dangerous ? 'danger' : 'primary'}
              disabled={!valid || pending}
              onClick={onConfirm}
            >
              {action}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4 text-base text-secondary">
          {children}
          {typeToConfirm === undefined ? null : (
            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-secondary">
                <SafeTrans
                  t={t}
                  i18nKey="confirm.typeToConfirm"
                  values={{ text: typeToConfirm }}
                  components={{ strong: <strong className="text-primary" /> }}
                />
              </span>
              <Input
                value={text}
                autoComplete="off"
                onChange={(event) => {
                  setText(event.target.value);
                }}
              />
            </label>
          )}
          {error ? (
            <p role="alert" className="text-sm text-danger-text">
              {error}
            </p>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
