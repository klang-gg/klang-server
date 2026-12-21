/**
 * Using a bot's command and what comes back (Klang 0.0.26; docs/03, "Comandos e interacciones"):
 * @klang/client's, shared with the phone (docs/19, M1-N). Imported from here so the API's adapter
 * is in place before the first request.
 */
import './api.js';

export * from '@klang/client/interactions';
