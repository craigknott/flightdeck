import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, onTestFinished } from 'vitest';
import { createRequester } from '../src/network.ts';

it('refuses a public name that leads to an address inside the home', async () => {
  const server = createServer((_request, response) => response.end('inside'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => void server.close());
  const { port } = server.address() as AddressInfo;
  const request = createRequester();
  const url = new URL(`http://localhost:${port}/`);
  await expect(request(url, {}, 'public')).rejects.toMatchObject({ cause: { code: 'EHOMEADDRESS' } });
  await expect(request(url, {}, 'any').then((response) => response.text())).resolves.toBe('inside');
});
