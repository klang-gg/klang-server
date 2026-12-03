import { useId } from 'react';
import type { ComponentProps } from 'react';

import { Input } from './input.js';

export interface TextFieldProps extends Omit<ComponentProps<'input'>, 'id'> {
  readonly label: string;
  /** What happened and what to do. Never "something went wrong". */
  readonly error?: string | undefined;
  /** Short help under the field, when the name isn't enough. */
  readonly hint?: string | undefined;
}

/**
 * Text field with its label always visible.
 *
 * The label goes on top and in lowercase: `docs/08` forbids uppercase labels and
 * placeholders used as labels, because they disappear right when the user needs them.
 */
export function TextField({ label, error, hint, ...props }: TextFieldProps) {
  const id = useId();
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium text-secondary">
        {label}
      </label>

      <Input
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        {...props}
      />

      {error ? (
        <p id={`${id}-error`} role="alert" className="text-sm text-danger-text">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-sm text-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
