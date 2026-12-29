import { get } from 'node:http';
import { isIP } from 'node:net';

const hostnamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const portPattern = /^[1-9]\d{0,4}$/;

function parseNamedHost(raw: string): string | undefined {
  const lowered = raw.trim().toLowerCase();
  if (lowered.length === 0 || lowered.startsWith('[')) return undefined;
  const colon = lowered.lastIndexOf(':');
  let host = lowered;
  if (colon >= 0) {
    if (lowered.indexOf(':') !== colon) return undefined;
    const portText = lowered.slice(colon + 1);
    const port = Number(portText);
    if (!portPattern.test(portText) || port < 1 || port > 65535) return undefined;
    host = lowered.slice(0, colon);
  }
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host.length === 0 || host.length > 253 || isIP(host) !== 0) return undefined;
  return hostnamePattern.test(host) ? host : undefined;
}

function hostedHost(raw: string): string | undefined {
  const prefix = 'https://';
  if (raw.trim() !== raw || !raw.toLowerCase().startsWith(prefix)) return undefined;
  const host = raw.slice(prefix.length).toLowerCase();
  if (host.length === 0 || host.length > 253 || isIP(host) !== 0) return undefined;
  return hostnamePattern.test(host) ? host : undefined;
}

function configuredHost(env: NodeJS.ProcessEnv): string | undefined {
  if (env['FLIGHTDECK_HOSTED'] === '1') return hostedHost(env['FLIGHTDECK_ORIGIN'] ?? '');
  if (env['FLIGHTDECK_PAIR_BY_NUMBER'] !== '1') return undefined;
  for (const entry of (env['FLIGHTDECK_ALLOW_HOSTS'] ?? '').split(',')) {
    const named = parseNamedHost(entry);
    if (named !== undefined) return named;
  }
  return undefined;
}

process.exitCode = 1;

const port = Number(process.env['FLIGHTDECK_WALL_PORT'] ?? '8770');
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  process.exit(1);
}

const host = configuredHost(process.env);
const request = get(
  {
    host: '127.0.0.1',
    port,
    path: '/healthz',
    agent: false,
    headers: host === undefined ? {} : { Host: host },
    timeout: 4000,
  },
  (response) => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => {
      body += chunk;
    });
    response.on('error', () => {
      process.exit(1);
    });
    response.on('end', () => {
      process.exit(response.complete && response.statusCode === 200 && body === 'ok' ? 0 : 1);
    });
  },
);
request.on('timeout', () => {
  request.destroy();
  process.exit(1);
});
request.on('error', () => {
  process.exit(1);
});
