import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import alerts from './index.ts';

describe('alerts plugin', () => {
  it('ingests Prometheus Alertmanager and Grafana webhook batches, deduplicates by fingerprint, and resolves alerts', async () => {
    const host = hostPlugin(alerts, {
      config: { announce: true, wakeOnCritical: true, keepResolvedMinutes: 10 },
      now: '2026-12-25T18:00:00Z',
    });

    await host.act(
      'ingest',
      {
        status: 'firing',
        receiver: 'Grafana',
        alerts: [
          {
            status: 'firing',
            fingerprint: 'fp-cpu',
            startsAt: '2026-12-25T17:55:00Z',
            labels: { alertname: 'HighCPU', severity: 'critical', service: 'checkout' },
            annotations: { summary: 'CPU at 96%' },
          },
          {
            status: 'firing',
            fingerprint: 'fp-disk',
            labels: { alertname: 'DiskLow', severity: 'warning', job: 'workers' },
          },
        ],
      },
      'hook',
    );

    expect(host.signal('open')).toBe(2);
    expect(host.signal('critical')).toBe(1);
    expect(host.signal('has-critical')).toBe(true);
    expect(host.alerts).toHaveLength(1);
    expect(host.alerts[0]?.options.priority).toBe('urgent');

    await host.act(
      'ingest',
      {
        status: 'resolved',
        alerts: [
          {
            status: 'resolved',
            fingerprint: 'fp-cpu',
            labels: { alertname: 'HighCPU', severity: 'critical', service: 'checkout' },
          },
        ],
      },
      'hook',
    );

    expect(host.signal('open')).toBe(1);
    expect(host.signal('critical')).toBe(0);
    expect(host.signal('has-critical')).toBe(false);
  });

  it('ingests Splunk Enterprise webhooks while stripping raw result rows and internal links', async () => {
    const host = hostPlugin(alerts, { now: '2026-12-25T18:00:00Z' });

    await host.act(
      'ingest',
      {
        sid: 'scheduler_admin_search_123',
        search_name: 'Checkout 5xx burst',
        app: 'payments',
        results_link: 'https://splunk.internal.corp/secret-link',
        result: { raw: 'Bearer secret_token_xyz', host: 'internal-01' },
      },
      'hook',
    );

    expect(host.signal('open')).toBe(1);
    const stored = JSON.stringify(host.store.read('alerts', 'alerts'));
    expect(stored).toContain('Checkout 5xx burst');
    expect(stored).not.toContain('secret_token_xyz');
    expect(stored).not.toContain('splunk.internal.corp');
  });

  it('supports manual fire, acknowledge, clear, and stale expiry', async () => {
    const host = hostPlugin(alerts, {
      config: { staleHours: 2, keepResolvedMinutes: 5 },
      now: '2026-12-25T18:00:00Z',
    });

    await host.act('fire', { id: 'db-1', title: 'Replica lag', severity: 'high', service: 'db' });
    expect(host.signal('unacknowledged')).toBe(1);

    await host.act('ack', { id: 'db-1', state: 'acked' });
    expect(host.signal('unacknowledged')).toBe(0);
    expect(host.signal('open')).toBe(1);

    await host.act('ack', { id: 'db-1', state: 'resolved' });
    host.setNow('2026-12-25T18:06:00Z');
    await host.run('prune');
    expect(host.items('board')).toEqual([]);
  });

  it('accepts long Grafana group titles and large Alertmanager batches while reporting dropped records', async () => {
    const host = hostPlugin(alerts, { now: '2026-12-25T18:00:00Z' });

    const longGrafana = await host.act(
      'ingest',
      {
        status: 'firing',
        receiver: 'Grafana Production Webhook Receiver Channel',
        title: `[FIRING:1] ${'A'.repeat(220)}`,
        alerts: [
          {
            status: 'firing',
            fingerprint: 'grafana-1',
            labels: { alertname: 'LatencyHigh', severity: 'critical', service: 'edge' },
            annotations: { summary: 'Latency above SLA' },
          },
        ],
      },
      'hook',
    );
    expect(longGrafana).toMatchObject({ processed: 1, retained: 1, dropped: 0, active: 1 });

    const largeBatch = await host.act(
      'ingest',
      {
        status: 'firing',
        alerts: Array.from({ length: 55 }, (_, index) => ({
          status: 'firing',
          fingerprint: `batch-${index}`,
          labels: { alertname: `Rule ${index}`, severity: 'warning' },
        })),
      },
      'hook',
    );
    expect(largeBatch).toMatchObject({ processed: 55, retained: 30, dropped: 26, active: 30 });
  });

  it('preserves acknowledgement on webhook retries, ignores delayed retries after resolve, and keeps resolved alerts closed on bulk ack', async () => {
    const host = hostPlugin(alerts, {
      config: { announce: true, keepResolvedMinutes: 30 },
      now: '2026-12-25T18:00:00Z',
    });

    const firingPayload = {
      status: 'firing',
      alerts: [
        {
          status: 'firing',
          fingerprint: 'fp-retry',
          startsAt: '2026-12-25T17:55:00Z',
          labels: { alertname: 'HighCPU', severity: 'critical', service: 'api' },
        },
      ],
    };

    await host.act('ingest', firingPayload, 'hook');
    expect(host.alerts).toHaveLength(1);
    expect(host.signal('unacknowledged')).toBe(1);

    await host.act('ack', { id: 'fp-retry', state: 'acked' });
    expect(host.signal('unacknowledged')).toBe(0);

    host.setNow('2026-12-25T18:05:00Z');
    await host.act('ingest', firingPayload, 'hook');
    expect(host.signal('unacknowledged')).toBe(0);
    expect(host.alerts).toHaveLength(1);

    await host.act('ack', { id: 'fp-retry', state: 'resolved' });
    expect(host.signal('open')).toBe(0);

    host.setNow('2026-12-25T18:06:00Z');
    await host.act('ingest', firingPayload, 'hook');
    expect(host.signal('open')).toBe(0);
    expect(host.alerts).toHaveLength(1);

    await host.act('ack', { id: '', state: 'acked' });
    expect(host.signal('open')).toBe(0);

    host.setNow('2026-12-25T18:07:00Z');
    await host.act(
      'ingest',
      {
        status: 'firing',
        alerts: [
          {
            status: 'firing',
            fingerprint: 'fp-retry',
            startsAt: '2026-12-25T18:07:00Z',
            labels: { alertname: 'HighCPU', severity: 'critical', service: 'api' },
          },
        ],
      },
      'hook',
    );
    expect(host.signal('open')).toBe(1);
    expect(host.signal('unacknowledged')).toBe(1);
    expect(host.alerts).toHaveLength(2);
  });

  it('rejects nonempty IDs that normalize to empty in ack and clear instead of running bulk updates', async () => {
    const host = hostPlugin(alerts, { now: '2026-12-25T18:00:00Z' });
    await host.act('fire', { id: 'keep-me', title: 'Primary error', severity: 'critical' });

    await expect(host.act('clear', { id: '!!!' })).rejects.toThrow(/letters or digits/i);
    await expect(host.act('ack', { id: '///', state: 'acked' })).rejects.toThrow(/letters or digits/i);
    expect(host.signal('open')).toBe(1);
    expect(host.signal('unacknowledged')).toBe(1);
  });

  it('tracks overflow and upstream truncatedAlerts without showing all clear until cleared', async () => {
    const host = hostPlugin(alerts, {
      config: { onlyWhenOpen: false, keepResolvedMinutes: 0 },
      now: '2026-12-25T18:00:00Z',
    });

    const capped = await host.act(
      'ingest',
      {
        status: 'firing',
        alerts: Array.from({ length: 31 }, (_, index) => ({
          status: 'firing',
          fingerprint: `cap-${index}`,
          labels: { alertname: `Cap ${index}`, severity: 'warning' },
        })),
      },
      'hook',
    );
    expect(capped).toMatchObject({ processed: 31, retained: 30, dropped: 1, active: 30 });
    expect(host.signal('open')).toBeUndefined();

    await host.act('ack', { id: '', state: 'resolved' });
    const board = host.items('board');
    expect(board).toHaveLength(1);
    expect(board[0]?.id).toBe('overflow');
    expect(host.signal('open')).toBeUndefined();

    await host.act('clear', { id: '', onlyResolved: false });
    expect(host.items('board')[0]?.id).toBe('clear');
    expect(host.signal('open')).toBe(0);

    const upstream = await host.act(
      'ingest',
      {
        status: 'firing',
        truncatedAlerts: 5,
        alerts: [
          {
            status: 'firing',
            fingerprint: 'up-1',
            labels: { alertname: 'Edge error', severity: 'high' },
          },
        ],
      },
      'hook',
    );
    expect(upstream).toMatchObject({ processed: 1, retained: 1, dropped: 5 });
    expect(host.signal('open')).toBeUndefined();
  });

  it('handles multi-occurrence ordering, same-batch firing+resolved, undated retries, and keepResolvedMinutes=0 tombstones', async () => {
    const host = hostPlugin(alerts, {
      config: { announce: true, wakeOnCritical: true, keepResolvedMinutes: 0 },
      now: '2026-12-25T18:00:00Z',
    });

    await host.act(
      'ingest',
      {
        status: 'firing',
        alerts: [
          {
            status: 'firing',
            fingerprint: 'fp-order',
            startsAt: '2026-12-25T17:50:00Z',
            labels: { alertname: 'OrderA', severity: 'critical' },
          },
        ],
      },
      'hook',
    );
    await host.act(
      'ingest',
      {
        status: 'firing',
        alerts: [
          {
            status: 'firing',
            fingerprint: 'fp-order',
            startsAt: '2026-12-25T17:58:00Z',
            labels: { alertname: 'OrderB', severity: 'critical' },
          },
        ],
      },
      'hook',
    );
    await host.act(
      'ingest',
      {
        status: 'resolved',
        alerts: [
          {
            status: 'resolved',
            fingerprint: 'fp-order',
            startsAt: '2026-12-25T17:50:00Z',
            labels: { alertname: 'OrderA', severity: 'critical' },
          },
        ],
      },
      'hook',
    );
    expect(host.signal('open')).toBe(1);

    await host.act(
      'ingest',
      {
        status: 'resolved',
        alerts: [
          {
            status: 'resolved',
            fingerprint: 'fp-order',
            startsAt: '2026-12-25T17:58:00Z',
            labels: { alertname: 'OrderB', severity: 'critical' },
          },
        ],
      },
      'hook',
    );
    expect(host.signal('open')).toBe(0);

    await host.act(
      'ingest',
      {
        status: 'firing',
        alerts: [
          {
            status: 'firing',
            fingerprint: 'fp-order',
            startsAt: '2026-12-25T17:58:00Z',
            labels: { alertname: 'OrderB', severity: 'critical' },
          },
        ],
      },
      'hook',
    );
    await host.act(
      'ingest',
      {
        status: 'firing',
        alerts: [
          {
            status: 'firing',
            fingerprint: 'fp-order',
            labels: { alertname: 'OrderB undated retry', severity: 'critical' },
          },
        ],
      },
      'hook',
    );
    expect(host.signal('open')).toBe(0);

    const alertsBefore = host.alerts.length;
    await host.act(
      'ingest',
      {
        status: 'firing',
        alerts: [
          {
            status: 'firing',
            fingerprint: 'fp-same-batch',
            startsAt: '2026-12-25T17:59:00Z',
            labels: { alertname: 'Transient', severity: 'critical' },
          },
          {
            status: 'resolved',
            fingerprint: 'fp-same-batch',
            startsAt: '2026-12-25T17:59:00Z',
            labels: { alertname: 'Transient', severity: 'critical' },
          },
        ],
      },
      'hook',
    );
    expect(host.signal('open')).toBe(0);
    expect(host.alerts).toHaveLength(alertsBefore);
  });

  it('accepts newer occurrences after a delayed resolution and avoids urgent interrupts after same-batch downgrade', async () => {
    const host = hostPlugin(alerts, {
      config: { announce: true, wakeOnCritical: true, keepResolvedMinutes: 0 },
      now: '2026-12-25T18:05:00Z',
    });

    await host.act(
      'ingest',
      {
        status: 'resolved',
        alerts: [
          {
            status: 'resolved',
            fingerprint: 'fp-delayed',
            startsAt: '2026-12-25T18:00:00Z',
            endsAt: '2026-12-25T18:01:00Z',
            labels: { alertname: 'IncidentA', severity: 'critical' },
          },
        ],
      },
      'hook',
    );
    expect(host.signal('open')).toBe(0);

    host.setNow('2026-12-25T18:06:00Z');
    await host.act(
      'ingest',
      {
        status: 'firing',
        alerts: [
          {
            status: 'firing',
            fingerprint: 'fp-delayed',
            startsAt: '2026-12-25T18:02:00Z',
            labels: { alertname: 'IncidentB', severity: 'high' },
          },
        ],
      },
      'hook',
    );
    expect(host.signal('open')).toBe(1);
    expect(host.alerts).toHaveLength(1);

    const beforeDowngrade = host.alerts.length;
    await host.act(
      'ingest',
      {
        status: 'firing',
        alerts: [
          {
            status: 'firing',
            fingerprint: 'fp-downgrade',
            startsAt: '2026-12-25T18:06:00Z',
            labels: { alertname: 'Spiky', severity: 'critical' },
          },
          {
            status: 'firing',
            fingerprint: 'fp-downgrade',
            startsAt: '2026-12-25T18:06:00Z',
            labels: { alertname: 'Spiky', severity: 'warning' },
          },
        ],
      },
      'hook',
    );
    expect(host.alerts).toHaveLength(beforeDowngrade);
  });

  it('handles undated recurrences, out-of-order resolutions, severity escalation, Splunk dedup, none severity, and scoped clear', async () => {
    const host = hostPlugin(alerts, {
      config: { announce: true, wakeOnCritical: true, keepResolvedMinutes: 0 },
      now: '2026-12-25T18:00:00Z',
    });

    await host.act(
      'ingest',
      { id: 'db-latency', title: 'DB latency', severity: 'critical', status: 'firing' },
      'hook',
    );
    expect(host.signal('open')).toBe(1);
    expect(host.alerts).toHaveLength(1);

    host.setNow('2026-12-25T18:05:00Z');
    await host.act('ack', { id: 'db-latency', state: 'resolved' });
    expect(host.signal('open')).toBe(0);

    host.setNow('2026-12-25T18:05:30Z');
    const quickRetry = await host.act(
      'ingest',
      { id: 'db-latency', title: 'DB latency', severity: 'critical', status: 'firing' },
      'hook',
    );
    expect(quickRetry).toMatchObject({ suppressed: 1, active: 0 });
    expect(host.alerts).toHaveLength(1);

    host.setNow('2026-12-25T20:05:00Z');
    const recurrence = await host.act(
      'ingest',
      { id: 'db-latency', title: 'DB latency', severity: 'critical', status: 'firing' },
      'hook',
    );
    expect(recurrence).toMatchObject({ suppressed: 0, active: 1 });
    expect(host.alerts).toHaveLength(2);

    await host.act(
      'ingest',
      {
        status: 'firing',
        alerts: [
          {
            status: 'firing',
            fingerprint: 'fp-ooo',
            startsAt: '2026-12-25T19:00:00Z',
            labels: { alertname: 'OutOfOrder', severity: 'critical' },
          },
        ],
      },
      'hook',
    );
    await host.act(
      'ingest',
      {
        status: 'resolved',
        alerts: [
          {
            status: 'resolved',
            fingerprint: 'fp-ooo',
            startsAt: '2026-12-25T19:05:00Z',
            labels: { alertname: 'OutOfOrder', severity: 'critical' },
          },
        ],
      },
      'hook',
    );
    await host.act(
      'ingest',
      {
        status: 'resolved',
        alerts: [
          {
            status: 'resolved',
            fingerprint: 'fp-ooo',
            startsAt: '2026-12-25T19:00:00Z',
            labels: { alertname: 'OutOfOrder', severity: 'critical' },
          },
        ],
      },
      'hook',
    );
    const alertsBeforeReplay = host.alerts.length;
    const replayB = await host.act(
      'ingest',
      {
        status: 'firing',
        alerts: [
          {
            status: 'firing',
            fingerprint: 'fp-ooo',
            startsAt: '2026-12-25T19:05:00Z',
            labels: { alertname: 'OutOfOrder', severity: 'critical' },
          },
        ],
      },
      'hook',
    );
    expect(replayB).toMatchObject({ suppressed: 1 });
    expect(host.alerts).toHaveLength(alertsBeforeReplay);

    await host.act(
      'ingest',
      { id: 'esc-1', title: 'Latency rising', severity: 'warning', status: 'firing' },
      'hook',
    );
    const alertsBeforeEsc = host.alerts.length;
    await host.act(
      'ingest',
      { id: 'esc-1', title: 'Latency critical', severity: 'critical', status: 'firing' },
      'hook',
    );
    expect(host.alerts).toHaveLength(alertsBeforeEsc + 1);
    expect(host.alerts.at(-1)?.options.priority).toBe('urgent');

    const alertsBeforeWatchdog = host.alerts.length;
    await host.act(
      'ingest',
      { id: 'watchdog', title: 'Watchdog', severity: 'none', status: 'firing' },
      'hook',
    );
    expect(host.alerts).toHaveLength(alertsBeforeWatchdog);

    await host.act('ingest', { sid: 'run-1', search_name: 'Checkout Errors', app: 'payments' }, 'hook');
    await host.act('ingest', { sid: 'run-2', search_name: 'Checkout Errors', app: 'payments' }, 'hook');
    await host.act('ingest', { sid: 'run-3', search_name: 'Checkout Errors', app: 'warehouse' }, 'hook');
    const stored = host.store.read('alerts', 'alerts') as readonly { id: string }[];
    expect(stored.filter(({ id }) => id === 'payments-checkout-errors')).toHaveLength(1);
    expect(stored.filter(({ id }) => id === 'warehouse-checkout-errors')).toHaveLength(1);

    const beforeSplunkRecur = host.alerts.length;
    host.setNow('2026-12-25T21:00:00Z');
    await host.act('ingest', { sid: 'run-4', search_name: 'Checkout Errors', app: 'payments' }, 'hook');
    expect(host.alerts).toHaveLength(beforeSplunkRecur + 1);

    await host.act('clear', { id: 'esc-1', onlyResolved: true });
    expect(
      (host.store.read('alerts', 'alerts') as readonly { id: string }[]).some(({ id }) => id === 'esc-1'),
    ).toBe(true);
  });

  it('resets the undated retry window for a newer resolved occurrence without extending it on resolution replays', async () => {
    const visibleHost = hostPlugin(alerts, {
      config: { keepResolvedMinutes: 10 },
      now: '2026-12-25T18:00:00Z',
    });
    await visibleHost.act(
      'ingest',
      {
        status: 'resolved',
        alerts: [
          {
            status: 'resolved',
            fingerprint: 'fp-win',
            startsAt: '2026-12-25T17:55:00Z',
            labels: { alertname: 'WinA' },
          },
        ],
      },
      'hook',
    );
    visibleHost.setNow('2026-12-25T18:03:00Z');
    await visibleHost.act(
      'ingest',
      {
        status: 'resolved',
        alerts: [
          {
            status: 'resolved',
            fingerprint: 'fp-win',
            startsAt: '2026-12-25T18:02:00Z',
            labels: { alertname: 'WinB' },
          },
        ],
      },
      'hook',
    );
    visibleHost.setNow('2026-12-25T18:03:01Z');
    const quickUndated = await visibleHost.act(
      'ingest',
      {
        status: 'firing',
        alerts: [{ status: 'firing', fingerprint: 'fp-win', labels: { alertname: 'WinB' } }],
      },
      'hook',
    );
    expect(quickUndated).toMatchObject({ suppressed: 1, active: 0 });

    const tombHost = hostPlugin(alerts, {
      config: { keepResolvedMinutes: 0 },
      now: '2026-12-25T18:00:00Z',
    });
    await tombHost.act(
      'ingest',
      {
        status: 'resolved',
        alerts: [
          {
            status: 'resolved',
            fingerprint: 'fp-tomb',
            startsAt: '2026-12-25T17:55:00Z',
            labels: { alertname: 'TombA' },
          },
        ],
      },
      'hook',
    );
    tombHost.setNow('2026-12-25T18:01:59Z');
    await tombHost.act(
      'ingest',
      {
        status: 'resolved',
        alerts: [
          {
            status: 'resolved',
            fingerprint: 'fp-tomb',
            startsAt: '2026-12-25T17:55:00Z',
            labels: { alertname: 'TombA' },
          },
        ],
      },
      'hook',
    );
    tombHost.setNow('2026-12-25T18:02:00Z');
    const allowedRecur = await tombHost.act(
      'ingest',
      {
        status: 'firing',
        alerts: [{ status: 'firing', fingerprint: 'fp-tomb', labels: { alertname: 'TombA' } }],
      },
      'hook',
    );
    expect(allowedRecur).toMatchObject({ suppressed: 0, active: 1 });
  });
});
