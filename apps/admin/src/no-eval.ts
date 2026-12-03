/**
 * Zod without `new Function` (docs/09).
 *
 * Zod 4 compiles object schemas with `new Function` if it can, and to find out it tries it
 * **when creating each schema**: with the build's CSP, without `unsafe-eval`, that attempt
 * shows up as a violation on every load, even though Zod catches it and carries on. Without
 * the compiler it validates just as well.
 *
 * It has to be set before the first schema is created, and schemas are created when
 * @klang/shared loads. That's why it goes like this: importing nothing (a module without
 * imports is evaluated first if it's main.tsx's first import) and through the door Zod
 * leaves for this, `globalThis.__zod_globalConfig`, which it reads on load.
 */
const global = globalThis as { __zod_globalConfig?: Record<string, unknown> };
global.__zod_globalConfig = { ...global.__zod_globalConfig, jitless: true };

export {};
