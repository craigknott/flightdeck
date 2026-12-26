import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

type Part = Record<string, unknown> & { children: Part[] };
type Reply = { status?: number; body: unknown };
type Call = { url: string; form: Record<string, string> };

const source = readFileSync(new URL('../wall/src/page.html', import.meta.url), 'utf8');
const script = /<script>([\s\S]*)<\/script>/.exec(source)?.[1] ?? '';

function part(): Part {
  const made: Part = { children: [] };
  made.append = (...parts: Part[]) => {
    made.children.push(...parts);
  };
  made.replaceChildren = (...parts: Part[]) => {
    made.children = parts;
  };
  Object.defineProperty(made, 'innerHTML', {
    get: () => '',
    set: () => {
      made.children = [];
    },
  });
  return made;
}

function open(answer: (url: string) => Reply) {
  const parts = new Map<string, Part>();
  const timers = new Map<number, () => void>();
  const calls: Call[] = [];
  let next = 1;
  const byId = (id: string): Part => {
    const known = parts.get(id);
    if (known) return known;
    const made = part();
    parts.set(id, made);
    return made;
  };
  const radios = () => byId('list').children.flatMap((label) => label.children.slice(0, 1));
  const document = {
    getElementById: byId,
    createElement: part,
    querySelector: (query: string) => {
      const value = /value="([^"]*)"/.exec(query)?.[1];
      const found =
        value === undefined
          ? radios().find((radio) => radio.checked === true)
          : radios().find((radio) => String(radio.value) === value);
      return found ?? null;
    },
  };
  const fetch = (url: string, init?: { body?: URLSearchParams }) => {
    calls.push({ url, form: Object.fromEntries(init?.body ?? []) });
    const reply = answer(url);
    const status = reply.status ?? 200;
    return Promise.resolve({ ok: status < 400, json: () => Promise.resolve(reply.body) });
  };
  const setTimeout = (run: () => void) => {
    timers.set(next, run);
    return next++;
  };
  const clearTimeout = (id: number) => {
    timers.delete(id);
  };
  runInNewContext(script, { document, fetch, setTimeout, clearTimeout, URLSearchParams });
  const settle = () => new Promise<void>((done) => setImmediate(done));
  return {
    byId,
    calls,
    radios,
    settle,
    async later() {
      const due = [...timers.values()];
      timers.clear();
      for (const run of due) run();
      await settle();
    },
    async press(id: string, handler: 'onclick' | 'onsubmit') {
      const run = byId(id)[handler] as (event: { preventDefault: () => void }) => unknown;
      await run({ preventDefault: () => undefined });
      await settle();
    },
    joins: () => calls.filter(({ url }) => url === '/join').map(({ form }) => form),
    asked: (url: string) => calls.filter((call) => call.url === url).length,
  };
}

const home = { name: 'Home', signal: -50, open: false };
const networks = (extra: Record<string, unknown> = {}): Reply => ({
  body: { ready: true, server: '', paired: false, again: false, networks: [home], ...extra },
});

async function joining(state: () => Reply, scan: () => Reply = networks) {
  const page = open((url) => (url === '/state' ? state() : url === '/join' ? { body: {} } : scan()));
  await page.settle();
  const [first] = page.radios();
  if (!first) throw new Error('The page listed no network.');
  first.checked = true;
  page.byId('pass').value = 'secret';
  return page;
}

describe('the setup page', () => {
  it('holds a script to run', () => {
    expect(script.length).toBeGreaterThan(500);
  });

  it('lists the networks, strongest first, and keeps the saved server', async () => {
    const far = { name: 'Far', signal: -80, open: true };
    const page = open(() => ({
      body: { ready: true, server: '192.168.1.9:8770', paired: true, again: false, networks: [far, home] },
    }));
    await page.settle();
    const names = page.byId('list').children.map((label) => label.children[1]?.textContent);
    expect(names).toEqual(['Home', 'Far', 'Another network']);
    expect(page.byId('server').value).toBe('192.168.1.9:8770');
    expect(page.byId('freshBox').hidden).toBe(false);
  });

  it('asks for a network before it joins', async () => {
    const page = open(() => networks());
    await page.settle();
    await page.press('form', 'onsubmit');
    expect(page.byId('said').textContent).toBe('Choose a network first.');
    expect(page.joins()).toEqual([]);
  });

  it('offers a found server for the owner to confirm and sends it only when they do', async () => {
    let state: Reply = { body: { state: 'joining', text: '' } };
    const page = await joining(() => state);
    await page.press('form', 'onsubmit');
    expect(page.joins()).toEqual([{ ssid: 'Home', pass: 'secret', server: '', fresh: '0' }]);
    expect(page.byId('go').disabled).toBe(true);
    state = { body: { state: 'found', text: '192.168.1.20:8772' } };
    await page.later();
    expect(page.byId('server').value).toBe('192.168.1.20:8772');
    expect(page.byId('more').open).toBe(true);
    expect(page.byId('go').disabled).toBe(false);
    expect(page.byId('go').textContent).toBe('Use this server');
    expect(page.byId('said').textContent).toContain('192.168.1.20:8772');
    expect(page.joins()).toHaveLength(1);
    await page.later();
    expect(page.asked('/state')).toBe(2);
    await page.press('form', 'onsubmit');
    expect(page.joins()[1]).toEqual({
      ssid: 'Home',
      pass: 'secret',
      server: '192.168.1.20:8772',
      fresh: '0',
    });
  });

  it('keeps an address the owner typed while the wall was joining, and says what it found', async () => {
    let state: Reply = { body: { state: 'joining', text: '' } };
    const page = await joining(() => state);
    await page.press('form', 'onsubmit');
    page.byId('server').value = '192.168.1.20:8770';
    state = { body: { state: 'found', text: '192.168.1.45:9876' } };
    await page.later();
    expect(page.byId('server').value).toBe('192.168.1.20:8770');
    expect(page.byId('go').textContent).toBe('Connect');
    expect(page.byId('go').disabled).toBe(false);
    expect(page.byId('said').textContent).toContain('192.168.1.45:9876');
    expect(page.byId('said').textContent).toContain('kept the address you typed');
    await page.press('form', 'onsubmit');
    expect(page.joins()[1]).toEqual({
      ssid: 'Home',
      pass: 'secret',
      server: '192.168.1.20:8770',
      fresh: '0',
    });
  });

  it('still reaches the confirmation when the owner looks for networks again while joining', async () => {
    let state: Reply = { body: { state: 'joining', text: '' } };
    let scan = networks();
    const page = await joining(
      () => state,
      () => scan,
    );
    await page.press('form', 'onsubmit');
    expect(page.asked('/state')).toBe(1);
    scan = networks({ ready: false, networks: [] });
    await page.press('again', 'onclick');
    expect(page.asked('/networks?again=1')).toBe(1);
    await page.later();
    expect(page.asked('/state')).toBe(2);
    expect(page.byId('go').disabled).toBe(true);
    scan = networks();
    state = { body: { state: 'found', text: '192.168.1.20:8772' } };
    await page.later();
    expect(page.byId('go').disabled).toBe(false);
    expect(page.byId('go').textContent).toBe('Use this server');
    expect(page.byId('server').value).toBe('192.168.1.20:8772');
    expect(page.radios().map((radio) => radio.checked === true)).toEqual([true, false]);
    await page.press('form', 'onsubmit');
    expect(page.joins()[1]).toEqual({
      ssid: 'Home',
      pass: 'secret',
      server: '192.168.1.20:8772',
      fresh: '0',
    });
  });

  it('keeps the chosen network while the list is empty for a new look', async () => {
    let state: Reply = { body: { state: 'joining', text: '' } };
    let scan = networks();
    const page = await joining(
      () => state,
      () => scan,
    );
    await page.press('form', 'onsubmit');
    scan = networks({ ready: false, networks: [] });
    await page.press('again', 'onclick');
    expect(page.radios()).toEqual([]);
    state = { body: { state: 'found', text: '192.168.1.20:8772' } };
    await page.later();
    expect(page.radios()).toEqual([]);
    expect(page.byId('go').textContent).toBe('Use this server');
    await page.press('again', 'onclick');
    await page.press('form', 'onsubmit');
    expect(page.byId('said').textContent).not.toBe('Choose a network first.');
    expect(page.joins()[1]).toEqual({
      ssid: 'Home',
      pass: 'secret',
      server: '192.168.1.20:8772',
      fresh: '0',
    });
  });

  it('keeps a typed network name through a new look and drops a network that is gone', async () => {
    let scan = networks();
    const page = await joining(
      () => ({ body: { state: 'joining', text: '' } }),
      () => scan,
    );
    const [, other] = page.radios();
    const [first] = page.radios();
    if (!first || !other) throw new Error('The page listed no network.');
    first.checked = false;
    other.checked = true;
    page.byId('other').value = ' Hidden ';
    scan = networks({ ready: false, networks: [] });
    await page.press('again', 'onclick');
    await page.press('form', 'onsubmit');
    expect(page.joins()[0]).toMatchObject({ ssid: 'Hidden' });
    scan = networks();
    await page.press('again', 'onclick');
    expect(page.radios().map((radio) => radio.checked === true)).toEqual([false, true]);
    const [home] = page.radios();
    const [, typed] = page.radios();
    if (!home || !typed) throw new Error('The page listed no network.');
    typed.checked = false;
    home.checked = true;
    scan = networks({ networks: [{ name: 'Elsewhere', signal: -40, open: true }] });
    await page.press('again', 'onclick');
    expect(page.radios().map((radio) => radio.checked === true)).toEqual([false, false]);
    await page.press('form', 'onsubmit');
    expect(page.byId('said').textContent).toBe('Choose a network first.');
  });

  it('reads edits and clears of a manually entered network during a pending rescan', async () => {
    let scan = networks();
    const page = await joining(
      () => ({ body: { state: 'joining', text: '' } }),
      () => scan,
    );
    const [first, other] = page.radios();
    if (!first || !other) throw new Error('The page listed no network.');
    first.checked = false;
    other.checked = true;
    page.byId('other').value = 'Original';
    scan = networks({ ready: false, networks: [] });
    await page.press('again', 'onclick');
    expect(page.radios()).toEqual([]);
    page.byId('other').value = ' Updated ';
    await page.press('form', 'onsubmit');
    expect(page.joins()[0]).toMatchObject({ ssid: 'Updated' });
    await page.press('again', 'onclick');
    expect(page.radios()).toEqual([]);
    page.byId('other').value = '   ';
    await page.press('form', 'onsubmit');
    expect(page.byId('said').textContent).toBe('Choose a network first.');
    expect(page.joins()).toHaveLength(1);
  });

  it('stops asking for networks once the owner joins', async () => {
    const waiting = open((url) =>
      url === '/state'
        ? { body: { state: 'joining', text: '' } }
        : url === '/join'
          ? { body: {} }
          : networks({ ready: false, networks: [] }),
    );
    await waiting.settle();
    const scans = waiting.asked('/networks');
    waiting.byId('list').children = [part()];
    const [label] = waiting.byId('list').children;
    label?.children.push({ children: [], checked: true, value: 'other' });
    waiting.byId('other').value = 'Hidden';
    waiting.byId('pass').value = 'secret';
    await waiting.press('form', 'onsubmit');
    await waiting.later();
    expect(waiting.asked('/networks')).toBe(scans);
    expect(waiting.joins()).toEqual([{ ssid: 'Hidden', pass: 'secret', server: '', fresh: '0' }]);
  });

  it('lets the owner try again after an error and says when it is done', async () => {
    let state: Reply = { body: { state: 'error', text: 'No Flightdeck server answered there.' } };
    const page = await joining(() => state);
    await page.press('form', 'onsubmit');
    expect(page.byId('said').className).toBe('error');
    expect(page.byId('go').disabled).toBe(false);
    expect(page.byId('more').open).toBe(true);
    state = { body: { state: 'done', text: 'Connected.' } };
    await page.press('form', 'onsubmit');
    expect(page.byId('said').textContent).toBe('Connected.');
    expect(page.byId('said').className).toBe('done');
  });

  it('shows what the wall refused', async () => {
    const page = open((url) =>
      url === '/join' ? { status: 400, body: { text: 'That address is not valid.' } } : networks(),
    );
    await page.settle();
    const [first] = page.radios();
    if (first) first.checked = true;
    await page.press('form', 'onsubmit');
    expect(page.byId('said').textContent).toBe('That address is not valid.');
    expect(page.byId('go').disabled).toBe(false);
    expect(page.asked('/state')).toBe(0);
  });
});
