import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import pagerduty from './index.ts';

describe('pagerduty plugin', () => {
  it('validates API key and ID lists', () => {
    expect(hostPlugin(pagerduty).instance.needs).toMatch(/API key/i);
    expect(
      hostPlugin(pagerduty, { config: { apiKey: 'pd-key', serviceIds: 'bad id!' } }).instance.needs,
    ).toMatch(/service ID/i);
    expect(
      hostPlugin(pagerduty, { config: { apiKey: 'pd-key', scheduleIds: '../etc' } }).instance.needs,
    ).toMatch(/schedule ID/i);
  });

  it('fetches incidents across pages, appends statuses[] array params, reads on-call, and alerts on new high-urgency pages', async () => {
    let secondPageTriggered = false;
    const host = hostPlugin(pagerduty, {
      config: {
        apiKey: 'pd-secret-key',
        region: 'eu',
        serviceIds: 'PSVC01',
        scheduleIds: 'PSCH01',
        announce: true,
        wakeOnHigh: true,
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url, headers }) => {
        expect(url.hostname).toBe('api.eu.pagerduty.com');
        expect(headers.get('authorization')).toBe('Token token=pd-secret-key');
        if (url.pathname === '/incidents') {
          expect(url.searchParams.get('date_range')).toBe('all');
          expect(url.searchParams.getAll('statuses[]')).toEqual(['triggered', 'acknowledged']);
          expect(url.searchParams.getAll('service_ids[]')).toEqual(['PSVC01']);
          const offset = Number(url.searchParams.get('offset') ?? '0');
          if (offset === 0) {
            return {
              incidents: [
                {
                  id: 'P1',
                  incident_number: 101,
                  title: 'Latency spike',
                  status: 'acknowledged',
                  urgency: 'high',
                  created_at: '2026-12-25T17:40:00Z',
                  service: { summary: 'API' },
                  assignments: [{ assignee: { summary: 'Alex' } }],
                },
              ],
              more: secondPageTriggered,
              total: secondPageTriggered ? 2 : 1,
            };
          }
          return {
            incidents: [
              {
                id: 'P2',
                incident_number: 102,
                title: 'Checkout 500s',
                status: 'triggered',
                urgency: 'high',
                created_at: '2026-12-25T17:58:00Z',
                service: { summary: 'Checkout' },
              },
            ],
            more: false,
            total: 2,
          };
        }
        if (url.pathname === '/oncalls') {
          return {
            oncalls: [
              {
                escalation_level: 1,
                schedule: { id: 'PSCH01', summary: 'Primary' },
                user: { summary: 'Alex Rivera' },
                start: '2026-12-22T08:00:00Z',
                end: '2026-12-29T08:00:00Z',
              },
            ],
          };
        }
        return undefined;
      },
    });

    await host.run('sync');
    expect(host.signal('triggered')).toBe(0);
    expect(host.signal('acknowledged')).toBe(1);
    expect(host.signal('open')).toBe(1);
    expect(host.signal('has-high-urgency')).toBe(true);
    expect(host.signal('on-call')).toBe('Alex Rivera');
    expect(host.items('oncall')).toHaveLength(1);
    expect(host.alerts).toHaveLength(0);

    secondPageTriggered = true;
    await host.run('sync');
    expect(host.signal('triggered')).toBe(1);
    expect(host.signal('open')).toBe(2);
    expect(host.alerts).toHaveLength(1);
    expect(host.alerts[0]?.options.priority).toBe('urgent');
  });

  it('keeps incidents visible when the on-call lookup fails and clears stale data after expiry', async () => {
    const host = hostPlugin(pagerduty, {
      config: { apiKey: 'pd-key', scheduleIds: 'PSCH01' },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        if (url.pathname === '/incidents') {
          return {
            incidents: [
              {
                id: 'P1',
                incident_number: 5,
                title: 'Worker down',
                status: 'triggered',
                urgency: 'low',
                created_at: '2026-12-25T17:50:00Z',
              },
            ],
            more: false,
            total: 1,
          };
        }
        if (url.pathname === '/oncalls') return new Response('forbidden', { status: 403 });
        return undefined;
      },
    });

    await host.run('sync');
    expect(host.items('incidents')).toHaveLength(1);
    expect(host.items('oncall')).toEqual([]);
    expect(host.signal('triggered')).toBe(1);

    host.setNow('2026-12-25T18:20:00Z');
    await host.run('watch');
    expect(host.items('incidents')).toEqual([]);
    expect(host.signal('triggered')).toBeUndefined();
  });

  it('paginates on-calls across pages and avoids waking for old incidents pulled into a truncated window', async () => {
    const onCallOffsets: number[] = [];
    let closedOne = false;
    const host = hostPlugin(pagerduty, {
      config: { apiKey: 'pd-key', scheduleIds: 'PSCH01', announce: true, wakeOnHigh: true },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        if (url.pathname === '/oncalls') {
          const offset = Number(url.searchParams.get('offset') ?? '0');
          onCallOffsets.push(offset);
          if (offset === 0) {
            return {
              oncalls: [
                {
                  escalation_level: 1,
                  schedule: { id: 'PSCH01', summary: 'Primary' },
                  user: { summary: 'Alex Rivera' },
                },
              ],
              more: true,
            };
          }
          return {
            oncalls: [
              {
                escalation_level: 2,
                schedule: { id: 'PSCH02', summary: 'Secondary' },
                user: { summary: 'Sam Chen' },
              },
            ],
            more: false,
          };
        }
        if (url.pathname === '/incidents') {
          const offset = Number(url.searchParams.get('offset') ?? '0');
          const base = closedOne ? 1 : 0;
          return {
            incidents: Array.from({ length: 100 }, (_, index) => ({
              id: `P-${offset + index + base}`,
              incident_number: offset + index + base,
              title: `Incident ${offset + index + base}`,
              status: 'triggered',
              urgency: 'high',
              created_at: '2026-12-20T12:00:00Z',
            })),
            more: true,
            total: 350,
          };
        }
        return undefined;
      },
    });

    await host.run('sync');
    expect(onCallOffsets).toEqual([0, 1]);
    expect(host.items('oncall')).toHaveLength(1);
    const [onCallBoard] = host.items('oncall') as readonly {
      data: { entries: readonly { userName: string }[]; truncated: boolean };
    }[];
    expect(onCallBoard?.data.entries.map(({ userName }) => userName)).toEqual(['Alex Rivera', 'Sam Chen']);
    expect(onCallBoard?.data.truncated).toBe(false);

    closedOne = true;
    host.setNow('2026-12-25T18:02:00Z');
    await host.run('sync');
    expect(host.alerts).toHaveLength(0);

    let retriggered = false;
    const retriggerHost = hostPlugin(pagerduty, {
      config: { apiKey: 'pd-key', announce: true, wakeOnHigh: true },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        const offset = Number(url.searchParams.get('offset') ?? '0');
        return {
          incidents: Array.from({ length: 100 }, (_, index) => ({
            id: `R-${offset + index}`,
            incident_number: offset + index,
            title: `Incident ${offset + index}`,
            status:
              offset === 0 && index === 0 ? (retriggered ? 'triggered' : 'acknowledged') : 'acknowledged',
            urgency: 'high',
            created_at: '2026-12-20T12:00:00Z',
          })),
          more: true,
          total: 350,
        };
      },
    });
    await retriggerHost.run('sync');
    expect(retriggerHost.alerts).toHaveLength(0);
    retriggered = true;
    retriggerHost.setNow('2026-12-25T18:02:00Z');
    await retriggerHost.run('sync');
    expect(retriggerHost.alerts).toHaveLength(1);
    expect(retriggerHost.alerts[0]?.options.priority).toBe('urgent');
  });
});
