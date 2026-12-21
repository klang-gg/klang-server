/**
 * A bot's modal in the web (Klang 0.0.27, U6; docs/08, "Componentes de bots"; docs/03,
 * `INTERACTION_MODAL`): the form's rules, its store and sending it are @klang/client's, shared
 * with the phone (docs/19, M1-N). Sending it here makes its nonce with the browser's `crypto`.
 */
import {
  submitModal as submit,
  type ModalValues,
  type OpenModal,
  type SubmitResult,
} from '@klang/client/bot-modals';

import './api.js';

export * from '@klang/client/bot-modals';

/** Sends the modal (see @klang/client/bot-modals), with this tab's nonce. */
export function submitModal(open: OpenModal, values: ModalValues): Promise<SubmitResult> {
  return submit(open, values, crypto.randomUUID());
}
