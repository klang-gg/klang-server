import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { configureSnowflake } from '@klang/shared';

/**
 * The integration tests talk to the development database, and the configuration lives in
 * the root's `.env`. Vitest doesn't load it into `process.env` on its own, so it's done
 * here.
 */
const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

/**
 * The tests generate ids in their own process (signing up, claiming an account) while the
 * API runs separately. With the same snowflake worker and process, two ids from the same
 * millisecond came out equal and clashed in the database. 31/31 is kept for the tests: no
 * application process uses it.
 */
configureSnowflake({ workerId: 31, processId: 31 });
