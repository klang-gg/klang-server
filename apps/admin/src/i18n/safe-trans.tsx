/**
 * `Trans` with its values escaped: the only way to put a sentence with markup on screen
 * (docs/09, translated sentences). The plain one is forbidden by ESLint.
 *
 * `Trans` interpolates the values into the translated sentence and then parses the result
 * as markup to turn `<strong>`, `<name>` or `<anchor>` into the components it's given.
 * With `escapeValue: false` (the global setting, because React already escapes what `t()`
 * returns), a display name like `<name style="">x</name>` became one more tag: its
 * attributes overrode the component's props (a `style` string crashed React, an `href`
 * replaced a link's, a `class` added classes). Here the values are escaped before parsing,
 * so a name is always text, and `shouldUnescape` turns the entities back into characters
 * when painting: "Tom & Jerry" is shown as written, never as "Tom &amp; Jerry".
 */
import { createElement, type ComponentType } from 'react';
import { Trans } from 'react-i18next';

interface LooseTransProps {
  readonly tOptions?: { readonly interpolation?: Record<string, unknown> } & Record<
    string,
    unknown
  >;
  readonly [prop: string]: unknown;
}

/** The props go through as they are: the types are `Trans`'s, see `SafeTrans`. */
const UntypedTrans = Trans as unknown as ComponentType<LooseTransProps>;

function EscapedTrans(props: LooseTransProps) {
  return createElement(UntypedTrans, {
    ...props,
    tOptions: {
      ...props.tOptions,
      interpolation: { ...props.tOptions?.interpolation, escapeValue: true },
    },
    shouldUnescape: true,
  });
}

/** Same props and types as `Trans` (the key is checked against the namespace's texts). */
export const SafeTrans = EscapedTrans as unknown as typeof Trans;
