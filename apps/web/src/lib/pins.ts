/**
 * Pinned messages on the client (docs/02, pins): @klang/client's, shared with the phone
 * (docs/19). Imported from here so the API's adapter is in place before the first request.
 */
import './api.js';

export {
  applyPinsUpdate,
  pinsKey,
  removeFromPins,
  updateInPins,
  usePinMessage,
  usePins,
} from '@klang/client/pins';
