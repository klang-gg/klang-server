import { twoFactorClient, usernameClient } from 'better-auth/client/plugins';
import { createAuthClient } from 'better-auth/react';

import { API_URL } from './env.js';

/**
 * Better Auth, with 2FA: the panel requires it. The session goes in an HttpOnly cookie of
 * the API, which lives on another origin: `credentials: 'include'` isn't optional.
 */
export const authClient = createAuthClient({
  baseURL: API_URL,
  fetchOptions: { credentials: 'include' },
  plugins: [usernameClient(), twoFactorClient()],
});
