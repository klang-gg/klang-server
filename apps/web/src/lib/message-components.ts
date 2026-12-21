/**
 * A bot's message components in the web (Klang 0.0.27, U4 and U5; docs/08, "Componentes de
 * bots"): the rules are @klang/client's, shared with the phone (docs/19, M1-N). Pressing one here
 * makes its nonce with the browser's `crypto` and says a refusal with a toast.
 */
import { pressComponent as press } from '@klang/client/message-components';

import './api.js';
import { notifyFailure } from './menu-actions.js';

export * from '@klang/client/message-components';

/**
 * Presses a button or sends a select's values (Discord's `MESSAGE_COMPONENT`): the message's
 * controls wait at once; if the API says no, they're back and a toast says why (`fallback` when
 * it doesn't say).
 */
export function pressComponent(input: {
  readonly message: Parameters<typeof press>[0]['message'];
  readonly customId: string;
  readonly componentType: 2 | 3 | 5 | 6 | 7 | 8;
  readonly values?: readonly string[];
  readonly fallback: string;
}): void {
  const { fallback, ...rest } = input;
  press({
    ...rest,
    nonce: crypto.randomUUID(),
    onError: (error) => {
      notifyFailure(error, fallback);
    },
  });
}
