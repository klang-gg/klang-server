import { createServer, type Server } from 'node:net';

/**
 * The ports for the test gateways: the one in the environment variable if given, and
 * otherwise a free one handed out by the OS. Fixed ones clashed with the dev stacks running
 * at the same time on the same machine (one with `GATEWAY_PORT=3102` and the resume test,
 * which used 3102 and 3103) and with each other. Tests only: it doesn't go into the build.
 */
export async function getTestPort(envVar?: string): Promise<number> {
  const given = envVar === undefined ? undefined : process.env[envVar];
  if (given !== undefined && given !== '') return Number(given);
  const [port] = await freePorts(1);
  if (port === undefined) throw new Error('The OS did not hand out any free port.');
  return port;
}

/**
 * As many free TCP ports as requested, all different: listen on 0 with all of them at
 * once (so the OS doesn't repeat), see which ones it gave, and release them.
 */
export async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from(
      { length: count },
      () =>
        new Promise<Server>((resolve, reject) => {
          const server = createServer();
          server.unref();
          server.once('error', reject);
          server.listen(0, () => {
            resolve(server);
          });
        }),
    ),
  );
  const ports = servers.map((server) => {
    const address = server.address();
    return typeof address === 'object' && address !== null ? address.port : 0;
  });
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
  if (ports.some((port) => port === 0)) {
    throw new Error('The OS did not hand out the requested free ports.');
  }
  return ports;
}
