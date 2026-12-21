/**
 * The bots' slash commands in the composer (Klang 0.0.26; docs/08, "El selector de comandos"):
 * the picker's list and the editor's rules are @klang/client's, shared with the phone (docs/19,
 * M1-T). The components are in components/command-composer.tsx. Imported from here so the API's
 * adapter is in place before the first request.
 */
import './api.js';

export * from '@klang/client/commands';
