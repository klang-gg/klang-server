/** The version of the bots' REST API and gateway Klang speaks. */
export const API_VERSION = 10;

/** The versions accepted in `/api/v{n}` and in the gateway's `?v=`: 9 is an alias of 10. */
export const SUPPORTED_API_VERSIONS: readonly number[] = [9, 10];
