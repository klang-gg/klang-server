import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The integration tests start a real bot gateway and talk to the API of the root `.env`, as the
 * people's gateway's do. Vitest doesn't load it into `process.env` on its own.
 */
const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
