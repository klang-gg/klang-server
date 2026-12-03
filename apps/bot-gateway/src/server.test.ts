import { afterEach, describe, expect, it } from 'vitest';

import { startServer, type BotGatewayServer } from './server.js';

describe('the bot gateway skeleton (0.0.25)', () => {
  let server: BotGatewayServer | null = null;

  afterEach(() => {
    server?.close();
    server = null;
  });

  it('answers the health check the deploy asks for', async () => {
    server = await startServer({ host: '127.0.0.1', port: 0 });
    expect(server.port).toBeGreaterThan(0);
    const response = await fetch(`http://127.0.0.1:${String(server.port)}/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('answers nothing else for now', async () => {
    server = await startServer({ host: '127.0.0.1', port: 0 });
    const response = await fetch(`http://127.0.0.1:${String(server.port)}/api/v10/gateway`);
    expect(response.status).toBe(404);
  });

  it('frees the port when it closes, and closing twice is harmless', async () => {
    server = await startServer({ host: '127.0.0.1', port: 0 });
    const { port } = server;
    server.close();
    server.close();
    await expect(fetch(`http://127.0.0.1:${String(port)}/health`)).rejects.toThrow();
    // The same port can be taken again.
    server = await startServer({ host: '127.0.0.1', port });
    expect(server.port).toBe(port);
  });
});
