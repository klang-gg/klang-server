/**
 * What changes to your sign-in details share (Settings › Account and Settings › Security): a
 * dialog with what's being changed, your password and, if you have two-step verification,
 * your app's code; and the API's errors spread by field.
 *
 * The server decides (credentials.ts in the API): here we only validate beforehand to warn
 * without waiting, with the same rules from `@klang/shared`.
 */
import {
  useCredentialConfirmation as useConfirmation,
  type CredentialText,
  type FieldErrors,
} from '@klang/client/credentials';
import { Button, Dialog, DialogContent, TextField } from '@klang/ui';
import type { ReactNode, SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { translate } from '../i18n/index.js';

/** The sentences the API's errors are told with (@klang/client/credentials), when they happen. */
const TEXT_KEYS = {
  couldNotSave: 'change.errors.couldNotSave',
  tooManyAttempts: 'common.tooManyAttempts',
  wrongPassword: 'common.wrongPassword',
  samePassword: 'change.errors.samePassword',
  alreadyYourEmail: 'change.errors.alreadyYourEmail',
} as const satisfies Record<CredentialText, string>;

/** Called on failure (not on render): `translate` gives the text in that moment's language. */
function credentialText(key: CredentialText): string {
  return translate(TEXT_KEYS[key], { ns: 'settings' });
}

/**
 * A change's dialog: the fields of what's being changed, and below them your password and,
 * if needed, the code. The button says what's going to happen (docs/08).
 */
export function CredentialChangeDialog({
  open,
  onOpenChange,
  title,
  description,
  action,
  submitting,
  errors,
  needsCode,
  password,
  onPassword,
  passwordLabel,
  code,
  onCode,
  onSubmit,
  ready,
  children,
  passwordFirst = false,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description: string;
  readonly action: string;
  readonly submitting: boolean;
  readonly errors: FieldErrors;
  readonly needsCode: boolean;
  readonly password: string;
  readonly onPassword: (value: string) => void;
  readonly passwordLabel?: string;
  readonly code: string;
  readonly onCode: (value: string) => void;
  readonly onSubmit: () => void;
  readonly ready: boolean;
  readonly children?: ReactNode;
  /** The current password goes before what's being changed (when changing the password). */
  readonly passwordFirst?: boolean;
}) {
  const { t } = useTranslation(['settings', 'common']);
  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (ready && !submitting) onSubmit();
  };
  const formId = `change-${title.replaceAll(' ', '-')}`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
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
              {t('common:actions.cancel')}
            </Button>
            <Button type="submit" form={formId} disabled={!ready || submitting}>
              {action}
            </Button>
          </>
        }
      >
        <form id={formId} onSubmit={submit} className="flex flex-col gap-5">
          <p className="text-base text-secondary text-pretty">{description}</p>
          {passwordFirst ? null : children}
          <TextField
            label={passwordLabel ?? t('common.yourPassword')}
            type="password"
            autoComplete="current-password"
            autoFocus={passwordFirst}
            value={password}
            onChange={(event) => {
              onPassword(event.target.value);
            }}
            error={errors.fields['password']}
          />
          {needsCode ? (
            <TextField
              label={t('common.verificationCode')}
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(event) => {
                onCode(event.target.value);
              }}
              hint={t('common.verificationCodeHint')}
              error={errors.fields['code']}
            />
          ) : null}
          {passwordFirst ? children : null}
          {errors.general ? (
            <p role="alert" className="text-sm text-danger-text">
              {errors.general}
            </p>
          ) : null}
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * What the dialogs share: the password, the code and the errors (@klang/client/credentials). The
 * code is asked for from the start if the account has 2FA, and also if the API says it's needed
 * (in case the session that was read was from before it was set up).
 */
export function useCredentialConfirmation(hasTwoFactor: boolean) {
  return useConfirmation(hasTwoFactor, credentialText);
}
