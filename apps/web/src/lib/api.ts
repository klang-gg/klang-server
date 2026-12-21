/**
 * Client for our own API (`/api/v1`): the one in @klang/client, with the web's adapter set
 * (platform.ts). The web's modules import it from here, so the adapter is always in place
 * before the first request.
 */
import './platform.js';

export { ApiRequestError, api } from '@klang/client/api';
