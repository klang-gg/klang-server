import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The integration tests start real gateway instances, and their configuration lives
 * in the root `.env`. Vitest doesn't load it into `process.env` on its own, so it is
 * done here.
 */
const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
