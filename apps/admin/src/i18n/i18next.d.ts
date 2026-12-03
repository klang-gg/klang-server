/**
 * The panel's translation keys, typed: they come from English, the source language and the
 * fallback. `t('reports:queue.title')` only compiles if the key exists. That the other
 * languages have the same keys (with each one's plural forms) and the same variables is
 * checked by translations.test.ts.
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
