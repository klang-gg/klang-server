/**
 * The translation keys, typed (docs/00, languages): they come from English, the source
 * language (the one texts are written in first) and also the fallback.
 * `t('chat:compositor.escribeA')` only compiles if the key exists, and with
 * `strictKeyChecks` a key that doesn't exist isn't allowed even if it has a default value.
 *
 * That the other languages have the same keys (with each one's plural forms) and the same
 * interpolations is checked by translations.test.ts.
 */
import 'i18next';

import type resources from './locales/en/index.js';

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'common';
    resources: typeof resources;
    returnNull: false;
    strictKeyChecks: true;
  }
}
