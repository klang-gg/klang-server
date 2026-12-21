/**
 * This gateway's resume buffer, mirrored in Valkey under `session:{id}` (docs/03, RESUME).
 * The logic is in packages/gateway-core (resume-buffer.ts), shared with the bots' gateway.
 */
import { createResumeBuffer } from '@klang/gateway-core';

import { valkey } from './valkey.js';

export { MAX_MIRRORED_FRAME_BYTES, mirrorOf } from '@klang/gateway-core';

export const {
  bufferFrame,
  bufferFrames,
  touchBuffer,
  dropBuffer,
  markClosed,
  readResumeBuffer,
  rememberOwner,
  ownerOf,
  forgetOwner,
} = createResumeBuffer({ valkey });
