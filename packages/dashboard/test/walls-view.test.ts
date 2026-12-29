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
        wallsMark: () => 0,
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
        wallsMark: () => 0,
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
        wallsMark: () => 0,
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
        wallsMark: () => 0,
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
    'shows no state of any wall and no count while the list is not known (pairByNumber %s)',
    (pairByNumber) => {
      const html = renderToStaticMarkup(
        createElement(WallsView, {
          walls: [
            makeWall({ id: '111111', name: 'One', pairing: 'waiting', connected: false }),
            makeWall({ id: '222222', name: 'Two', pairing: 'stalled', connected: false }),
            makeWall({ id: '333333', name: 'Three', pairing: null, connected: true }),
            makeWall({ id: '444444', name: 'Four', pairing: null, connected: false, secured: false }),
          ],
          firmware,
          pairByNumber,
          waiting: { total: 3, numbered: 1 },
          unsure: true,
          sharedPlace,
          wallsMark: () => 0,
          onWallsChanged: vi.fn(),
          onOutcomeUnknown: vi.fn(),
          onRefresh: vi.fn(),
          onOpenSharedPlace: vi.fn(),
          onError: vi.fn(),
        }),
      );

      expect(html).toContain('data-walls-unsure="true"');
      expect(html).toContain('this list may be out of date');
      expect(html.split('data-wall-pairing="unknown"')).toHaveLength(5);
      expect(html.split('>Not known<')).toHaveLength(5);
      for (const gone of [
        '>Paired<',
        '>Connected<',
        '>Offline<',
        '>Waiting for the wall<',
        '>Did not finish<',
        '>No key<',
        'data-wall-link=',
        'data-wall-pairing="paired"',
        'dot green',
        'dot amber',
        'dot red',
        'walls waiting to pair.',
        'waiting for a number',
      ]) {
        expect(html).not.toContain(gone);
      }
      if (pairByNumber) expect(html).toContain('The number of waiting walls is not known.');
    },
  );
});
