import { useId } from 'react';
import type { ComponentProps } from 'react';

import { cn } from '../cn.js';
import { useUiTexts } from '../ui-texts.js';

export interface TextAreaFieldProps extends Omit<ComponentProps<'textarea'>, 'id' | 'value'> {
  readonly label: string;
  readonly value: string;
  /** What happened and what to do. Never "something went wrong". */
  readonly error?: string | undefined;
  /** Short help under the field, when the name isn't enough. */
  readonly hint?: string | undefined;
}

/**
 * Multi-line text field, with its label always visible, like `TextField`.
 *
 * It grows with what's typed (from three lines to eight; then it scrolls) instead of
 * asking you to drag the corner. With `maxLength`, the count of what's written against
 * the limit goes bottom right: the browser cuts off when it gets there, and without the
 * count it looks like the keyboard stopped working.
 */
export function TextAreaField({
  label,
  error,
  hint,
  value,
  maxLength,
  className,
  ...props
}: TextAreaFieldProps) {
  const id = useId();
  const texts = useUiTexts();
  const help = error ? `${id}-error` : hint ? `${id}-hint` : null;
  const counter = maxLength === undefined ? null : `${id}-counter`;
  const describedBy = [help, counter].filter((part) => part !== null).join(' ');

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium text-secondary">
        {label}
      </label>

      <textarea
        id={id}
        value={value}
        maxLength={maxLength}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy === '' ? undefined : describedBy}
        className={cn(
          'block w-full resize-none rounded-ui bg-surface-ground px-3 py-2 text-lg text-primary sm:text-base',
          '[field-sizing:content] min-h-[calc(3lh+1rem)] max-h-[calc(8lh+1rem)]',
          'ring-1 ring-inset ring-line outline-none',
          'transition-[box-shadow] duration-150 ease-out',
          'placeholder:text-muted',
          'hover:ring-line-strong/60',
          'focus-visible:ring-2 focus-visible:ring-accent-hover',
          'disabled:cursor-not-allowed disabled:opacity-50',
          'aria-[invalid=true]:ring-danger',
          className,
        )}
        {...props}
      />

      {help || counter ? (
        <div className="flex items-start gap-3">
          {error ? (
            <p id={`${id}-error`} role="alert" className="flex-1 text-sm text-danger-text">
              {error}
            </p>
          ) : hint ? (
            <p id={`${id}-hint`} className="flex-1 text-sm text-muted">
              {hint}
            </p>
          ) : (
            <span className="flex-1" />
          )}
          {maxLength === undefined ? null : (
            <p
              id={`${id}-counter`}
              className={cn(
                'shrink-0 text-xs tabular-nums',
                value.length >= maxLength ? 'text-secondary' : 'text-muted',
              )}
            >
              <span aria-hidden="true">
                {value.length}/{maxLength}
              </span>
              <span className="sr-only">{texts.characterCount(value.length, maxLength)}</span>
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}
