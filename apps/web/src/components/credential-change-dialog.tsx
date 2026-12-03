/**
 * What changes to your sign-in details share (Settings › Account and Settings › Security): a
 * dialog with what's being changed, your password and, if you have two-step verification,
 * your app's code; and the API's errors spread by field.
 *
 * The server decides (credentials.ts in the API): here we only validate beforehand to warn
 * without waiting, with the same rules from `@klang/shared`.
 */
import { ErrorCode } from '@klang/shared';
import { Button, Dialog, DialogContent, TextField } from '@klang/ui';
import { useState, type ReactNode, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { translate } from '../i18n/index.js';
import { ApiRequestError } from '../lib/api.js';

/** The API's errors, spread by the field they refer to. */
interface FieldErrors {
  readonly fields: Readonly<Record<string, string>>;
  readonly general: string | null;
}

const NO_ERRORS: FieldErrors = { fields: {}, general: null };

/** When typing in a field, its error stops applying. */
function withoutError(errors: FieldErrors, field: string): FieldErrors {
  const { [field]: _removed, ...rest } = errors.fields;
  return { ...errors, fields: rest };
}

/**
 * What the API says in `details` for a field (credentials.ts) arrives in English: here goes
 * the translated text for each of the ones it sends. If another one arrives, the code's.
 */
function detailText(field: string, fallback: string): string {
  switch (field) {
    case 'newPassword':
      return translate('change.errors.samePassword', { ns: 'settings' });
    case 'email':
      return translate('change.errors.alreadyYourEmail', { ns: 'settings' });
    default:
      return fallback;
  }
}

/** Called on failure (not on render): `traducir` gives the text in that moment's language. */
function errorsOf(error: unknown): FieldErrors {
  if (!(error instanceof ApiRequestError)) {
    return {
      fields: {},
      general: translate('change.errors.couldNotSave', { ns: 'settings' }),
    };
  }
  if (error.status === 429) {
    return {
      fields: {},
      general: translate('common.tooManyAttempts', { ns: 'settings' }),
    };
  }
  switch (error.code) {
    case ErrorCode.INVALID_CREDENTIALS:
      return {
        fields: { password: translate('common.wrongPassword', { ns: 'settings' }) },
        general: null,
      };
    case ErrorCode.INVALID_TWO_FACTOR_CODE:
      return { fields: { code: error.message }, general: null };
    case ErrorCode.USERNAME_TAKEN:
      return { fields: { username: error.message }, general: null };
    case ErrorCode.INVALID_BODY: {
      // Ours arrives as `{ field: message }`; Zod's, as `[{ path, message }]`. Their messages
      // are in English: from Zod's only the field is used, with the (already translated)
      // text of the code, because here we validate beforehand with the same rules.
      const details = error.details;
      const fields: Record<string, string> = {};
      if (Array.isArray(details)) {
        for (const { path } of details as { path: string; message: string }[]) {
          fields[path] ??= error.message;
        }
      } else if (details && typeof details === 'object') {
        for (const [key, value] of Object.entries(details)) {
          if (typeof value === 'string') fields[key] = detailText(key, error.message);
        }
      }
      return Object.keys(fields).length > 0
        ? { fields, general: null }
        : { fields: {}, general: error.message };
    }
    default:
      return { fields: {}, general: error.message };
  }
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
 * What the dialogs share: the password, the code and the errors. The code is asked for from
 * the start if the account has 2FA, and also if the API says it's needed (in case the session
 * that was read was from before it was set up).
 */
export function useCredentialConfirmation(hasTwoFactor: boolean) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [codeRequested, setCodeRequested] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>(NO_ERRORS);
  const needsCode = hasTwoFactor || codeRequested;

  return {
    password,
    code,
    errors,
    needsCode,
    /** When typing in a field, its error stops applying. */
    onPassword: (value: string) => {
      setPassword(value);
      setErrors((previous) => withoutError(previous, 'password'));
    },
    onCode: (value: string) => {
      setCode(value);
      setErrors((previous) => withoutError(previous, 'code'));
    },
    clearError: (field: string) => {
      setErrors((previous) => ({ ...withoutError(previous, field), general: null }));
    },
    fail: (error: unknown) => {
      if (error instanceof ApiRequestError && error.code === ErrorCode.INVALID_TWO_FACTOR_CODE) {
        setCodeRequested(true);
      }
      setErrors(errorsOf(error));
    },
    reset: () => {
      setPassword('');
      setCode('');
      setErrors(NO_ERRORS);
    },
    ready: password !== '' && (!needsCode || /^\d{6}$/.test(code.trim())),
    credentials: () => ({
      password,
      ...(needsCode ? { code: code.trim() } : {}),
    }),
  };
}
