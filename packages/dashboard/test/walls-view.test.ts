import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { WallInfo } from '../src/types.ts';
import { WallsView } from '../src/views/WallsView.tsx';

function makeWall(changes: Partial<WallInfo> = {}): WallInfo {
  return {
    id: '0a1b2c',
    name: 'Hall',
    location: null,
    approved: true,
    moved: false,
    number: null,
    connected: false,
    seen: 1,
    address: null,
    version: '0.6.0',
    signal: null,
    heap: null,
    lowestHeap: null,
    largestBlock: null,
    channel: null,
    rejoins: null,
    dropReason: null,
    uptime: null,
    slowest: null,
    theme: null,
    starts: null,
    update: null,
    pictures: 0,
    cards: null,
    bytes: 0,
    caps: ['hmac'],
    secured: true,
    lostKey: false,
    bound: false,
    pairing: null,
    ...changes,
  };
}

const sharedPlace = { latitude: null, longitude: null };
const firmware = { available: null, error: null };
const idleBusy = {
  walls: {},
  pair: false,
  pairError: null,
  setPairError: () => undefined,
  confirmPair: null,
  setConfirmPair: () => undefined,
  beginWall: () => () => undefined,
  beginPair: () => ({
    end: () => undefined,
    setConfirm: () => undefined,
    setError: () => undefined,
    setBannerError: () => undefined,
  }),
};

describe('WallsView', () => {
  it('shows waiting counts, unnumbered notice, and waiting/stalled/paired states in pairByNumber mode', () => {
    const html = renderToStaticMarkup(
      createElement(WallsView, {
        walls: [
          makeWall({ id: '111111', name: 'One', pairing: 'waiting', connected: false }),
          makeWall({ id: '222222', name: 'Two', pairing: 'stalled', connected: false }),
          makeWall({ id: '333333', name: 'Three', pairing: null, connected: true }),
        ],
        firmware,
        pairByNumber: true,
        waiting: { total: 3, numbered: 1 },
        unsure: false,
        sharedPlace,
        busy: idleBusy,
        wallsMark: () => ({ mark: 0, order: null }),
        onWallsChanged: vi.fn(),
        onOutcomeUnknown: vi.fn(),
        onRefresh: vi.fn(),
        onOpenSharedPlace: vi.fn(),
        onError: vi.fn(),
      }),
    );

    expect(html).toContain('3 walls waiting to pair.');
    expect(html).toContain('2 walls are waiting for a number and will get one soon.');
    expect(html).toContain('Waiting for the wall');
    expect(html).toContain('Did not finish');
    expect(html).toContain('Type the new number shown on the panel to pair it again, or remove this entry.');
    expect(html).toContain('data-wall-pairing="paired">Paired<');
    expect(html).not.toContain('Waiting for approval');
    expect(html).not.toContain('>Approve<');
  });

  it('keeps the original approval view when pairByNumber is false', () => {
    const html = renderToStaticMarkup(
      createElement(WallsView, {
        walls: [makeWall({ id: 'abcdef', name: null, approved: false, number: '483 291', secured: false })],
        firmware,
        pairByNumber: false,
        waiting: { total: 0, numbered: 0 },
        unsure: false,
        sharedPlace,
        busy: idleBusy,
        wallsMark: () => ({ mark: 0, order: null }),
        onWallsChanged: vi.fn(),
        onOutcomeUnknown: vi.fn(),
        onRefresh: vi.fn(),
        onOpenSharedPlace: vi.fn(),
        onError: vi.fn(),
      }),
    );

    expect(html).toContain('Waiting for approval');
    expect(html).toContain('483 291');
    expect(html).toContain('>Approve<');
    expect(html).not.toContain('Pair a wall');
  });

  it('uses a neutral Walls heading so waiting and stalled entries are not labelled as paired', () => {
    const html = renderToStaticMarkup(
      createElement(WallsView, {
        walls: [
          makeWall({ id: '111111', name: 'One', secured: false, pairing: 'waiting', connected: false }),
          makeWall({ id: '222222', name: 'Two', secured: false, pairing: 'stalled', connected: false }),
        ],
        firmware,
        pairByNumber: true,
        waiting: { total: 0, numbered: 0 },
        unsure: false,
        sharedPlace,
        busy: idleBusy,
        wallsMark: () => ({ mark: 0, order: null }),
        onWallsChanged: vi.fn(),
        onOutcomeUnknown: vi.fn(),
        onRefresh: vi.fn(),
        onOpenSharedPlace: vi.fn(),
        onError: vi.fn(),
      }),
    );

    expect(html).toContain('<span>Walls</span><span class="mono">2</span>');
    expect(html).not.toContain('Paired walls');
    expect(html.toLowerCase()).not.toContain('paired');
  });

  it('shows a neutral badge and pairing instruction for an older unkeyed entry in pairByNumber mode', () => {
    const html = renderToStaticMarkup(
      createElement(WallsView, {
        walls: [
          makeWall({
            id: '444444',
            name: 'Legacy',
            approved: true,
            secured: false,
            pairing: null,
            connected: false,
          }),
        ],
        firmware,
        pairByNumber: true,
        waiting: { total: 0, numbered: 0 },
        unsure: false,
        sharedPlace,
        busy: idleBusy,
        wallsMark: () => ({ mark: 0, order: null }),
        onWallsChanged: vi.fn(),
        onOutcomeUnknown: vi.fn(),
        onRefresh: vi.fn(),
        onOpenSharedPlace: vi.fn(),
        onError: vi.fn(),
      }),
    );

    expect(html).toContain('<span class="badge" data-wall-pairing="no-key">No key</span>');
    expect(html).toContain('Pair this wall by typing the six-digit number shown on its panel above.');
    expect(html).not.toContain('data-wall-pairing="paired"');
    expect(html).not.toContain('>Paired<');
    expect(html).not.toContain('This wall proves who it is with its own key.');
    expect(html.toLowerCase()).not.toContain('paired');
  });

  it.each([true, false])(
    'renders only the title without a count, the notice, and Refresh while the state is not known (pairByNumber %s)',
    (pairByNumber) => {
      const stagedFirmware = {
        available: { version: '0.6.1', sha256: 'abc123', size: 200_000 },
        error: 'Bad archive',
      };
      const populatedHtml = renderToStaticMarkup(
        createElement(WallsView, {
          walls: [
            makeWall({
              id: '000000',
              name: null,
              approved: false,
              secured: false,
              number: '483 291',
              connected: true,
            }),
            makeWall({ id: '111111', name: 'One', pairing: 'waiting', connected: false }),
            makeWall({ id: '222222', name: 'Two', pairing: 'stalled', connected: false }),
            makeWall({
              id: '333333',
              name: 'Three',
              pairing: null,
              connected: true,
              version: '0.6.0',
              location: { latitude: 52.12345, longitude: 4.54321 },
            }),
            makeWall({ id: '444444', name: 'Four', pairing: null, connected: false, secured: false }),
          ],
          firmware: stagedFirmware,
          pairByNumber,
          waiting: { total: 3, numbered: 1 },
          unsure: true,
          sharedPlace,
          busy: idleBusy,
          wallsMark: () => ({ mark: 0, order: null }),
          onWallsChanged: vi.fn(),
          onOutcomeUnknown: vi.fn(),
          onRefresh: vi.fn(),
          onOpenSharedPlace: vi.fn(),
          onError: vi.fn(),
        }),
      );

      const emptyHtml = renderToStaticMarkup(
        createElement(WallsView, {
          walls: [],
          firmware,
          pairByNumber,
          waiting: { total: 0, numbered: 0 },
          unsure: true,
          sharedPlace,
          busy: idleBusy,
          wallsMark: () => ({ mark: 0, order: null }),
          onWallsChanged: vi.fn(),
          onOutcomeUnknown: vi.fn(),
          onRefresh: vi.fn(),
          onOpenSharedPlace: vi.fn(),
          onError: vi.fn(),
        }),
      );

      for (const html of [populatedHtml, emptyHtml]) {
        expect(html).toContain('<h1>Walls</h1>');
        expect(html).toContain('data-walls-unsure="true"');
        expect(html).toContain('A change got no answer from the server');
        expect(html).toContain('the state of the walls is not known');
        expect(html).toContain('Press Refresh');
        expect(html).toContain('<span>Refresh</span>');
        for (const gone of [
          'data-wall-id=',
          'data-wall-pairing=',
          'data-wall-link=',
          'Not known',
          '483 291',
          '000000',
          '111111',
          '222222',
          '333333',
          '444444',
          'One',
          'Two',
          'Three',
          'Four',
          'Approve',
          'Dismiss',
          'Rename',
          'Remove',
          'Pair a wall',
          'pair-form',
          'Pairing number',
          'Wall name',
          'Pair wall',
          'Waiting for approval',
          'Approved walls',
          'section-title',
          'No walls yet',
          'No approved walls yet',
          'walls waiting to pair',
          'waiting for a number',
          'Paired',
          'Connected',
          'Offline',
          'Waiting for the wall',
          'Did not finish',
          'No key',
          'Set location',
          'Edit location',
          '52.12345',
          'Update to 0.6.1',
          'Staged firmware',
          'Bad archive',
          'class="mono"',
          'class="badge',
        ]) {
          expect(html).not.toContain(gone);
        }
      }
    },
  );
});
