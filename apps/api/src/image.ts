/**
 * Image type detection by **magic bytes**. The functions live in
 * `@klang/shared` (images.ts), because the web needs them too (stickers, docs/02);
 * they are re-exported here so every place in the API that uses them stays untouched.
 */
export {
  ANIMATION_PROBE_LENGTH,
  IMAGE_SIGNATURE_LENGTH,
  contentTypeOf,
  detectImageFormat,
  isAnimated,
  extensionOf,
  imageDimensions,
  type ImageFormat,
  type ImageDimensions,
} from '@klang/shared';
