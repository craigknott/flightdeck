# Writing a plugin

A plugin is one folder with an `index.ts` file. It can add screens, alerts, themes, transitions, facts for automations,
and things that phones and scripts can call. Plugins that ship with Flightdeck live in `plugins/`. Your own live in the
data folder, in `~/.flightdeck/plugins/<id>/`, and load in the same way.

A plugin runs with the rights of the server. Add only plugins that you wrote or trust.

## A first plugin

```ts
import { definePlugin, field, header, z } from '@flightdeck/sdk';

const answer = z.object({ people: z.array(z.object({ name: z.string(), craft: z.string() })) });

export default definePlugin({
  sdk: 1,
  id: 'astronauts',
  name: 'People in space',
  summary: 'Who is in space right now.',
  icon: 'rocket',
  category: 'sky',
  network: ['example.com'],
  credits: [{ name: 'Example', url: 'https://example.com' }],
  config: z.object({
    most: field.number('Names to show', { fallback: 4, min: 1, max: 5 }),
  }),
  setup: (wall) => {
    let names: string[] = [];

    wall.job('people', { every: '6h' }, async () => {
      const { people } = await wall.fetch.json('https://example.com/people.json', answer, { staleFor: '3d' });
      names = people.map(({ name }) => name);
    });

    wall.screen<readonly string[]>('now', {
      name: 'In space now',
      samples: [
        { name: 'Two people', data: ['Ada Example', 'Grace Example'] },
        { name: 'Long names', data: ['Alexandria Featherstonehaugh-Example', 'Bo', 'Cy', 'Di'] },
      ],
      items: () => (names.length === 0 ? [] : [{ id: 'now', data: names.slice(0, wall.config.most) }]),
      render: (canvas, { data, theme }) => {
        const top = header(canvas, {
          title: 'IN SPACE',
          icon: 'rocket',
          color: theme.accent,
          aside: `${data.length}`,
        });
        data.forEach((name, row) =>
          canvas.text(name, 3, top + 2 + row * 12, { color: theme.text, max: 122 }),
        );
      },
    });
  },
});
```

Two complete examples to read: [`plugins/clock`](../plugins/clock/index.ts) needs no network.
[`plugins/launches`](../plugins/launches/index.ts) reads a feed, counts down, sets a fact, and raises an alert.

## The rules

Tools check most of these. `pnpm check:plugin <id>` runs them all.

1. **`setup()` only registers things.** It returns at once. Reading, saving, and alerts belong in jobs, actions, and
   event handlers. The server also calls `setup()` to list what a plugin offers before anyone turns it on.
2. **A drawing depends only on its arguments.** The same scene always gives the same picture. Use `scene.now`,
   `scene.t`, `random(seed)`, `hash()`, and `noise()`. Never use `Date.now()` or `Math.random()`. Never change `data`.
3. **Every setting has a default.** The `field` helpers do this for you. When something is really missing, call
   `wall.needs('Choose a team.')` in `setup()`: the dashboard shows the text, and no job runs.
4. **Check data from outside.** `wall.fetch.json` takes a Zod schema. Ask only for the fields that you use, and allow
   `null` where the source can send it (`z.string().nullish()`).
5. **A plugin uses only its own folder and `@flightdeck/sdk`.** Libraries it needs are in `plugins/package.json`. Large
   data goes in a `.json` file next to `index.ts`: `import places from './places.json' with { type: 'json' }`.
6. **No comments in code.** Names and small functions carry the meaning.
7. **Show nothing when there is nothing to say.** Return `[]` from `items()`. The wall goes on to the next screen. An
   empty table or a "no data" page is worse than no page.
8. **Never show old news as new.** `items()` runs often, so filter there with `wall.now()`: a game that ended yesterday
   or a flight that left the area must go.

## The definition

| Field | Meaning |
|---|---|
| `sdk` | Always `1` |
| `id` | The name of the folder: small letters, digits, and dashes |
| `name`, `summary`, `icon`, `category` | How the dashboard lists it. The summary is one sentence with a full stop |
| `network` | The hosts it may reach through `wall.fetch`: `api.example.com`, `*.example.com`, `*` for any public host, `home` for devices in the house |
| `pace` | The shortest gap between requests to a host: `{ 'api.example.com': '2s' }`. Follow the source's own limits |
| `credits` | The sources of the data, with a link. Required when `network` is not empty |
| `config` | A Zod object made with the `field` helpers. It becomes the settings form |
| `upgrade(config)` | Optional. Turns settings of an older version into the current shape |
| `setup(wall)` | Registers everything |

Categories: `sky`, `sports`, `home`, `time`, `weather`, `media`, `news`, `looks`, `tools`.

## Settings

| Helper | Gives |
|---|---|
| `field.text(title, { fallback, placeholder, max, widget: 'textarea' })` | Text |
| `field.secret(title)` | A password, key, or private link. It is stored apart from the settings, and hidden in every log and message |
| `field.toggle(title, { fallback })` | On or off |
| `field.number(title, { fallback, min, max, step, unit })` | A number |
| `field.choice(title, { value: 'Label' }, { fallback })` | One of a few |
| `field.choices(title, { value: 'Label' }, { fallback: [] })` | Several of a few |
| `field.pick(title, 'list')`, `field.picks(title, 'list')` | One or several from a searchable list that `wall.options('list', search)` provides |
| `field.color`, `field.time`, `field.days` | `#rrggbb`, `07:30`, and weekdays 1 (Monday) to 7 |
| `field.date(title)` | `2026-12-25`, or `12-25` for every year. Empty when not set |
| `field.picture(title)` | A picture that the user added. Load it with `wall.pictures.load({ media: id }, ...)` |
| `field.coordinates(title)` | `{ latitude, longitude }` or `null` |
| `field.list(title, item, { fallback, max, itemName })` | A list. The item is usually a `z.object` of fields |
| `field.group(title, { ... })` | Fields that belong together |

Every helper also takes `description`, `advanced: true` (hidden under "More"), and `showWhen: { other: value }`.

Good settings are few. Pick the default that most homes want, and make the plugin useful before anyone changes anything.

## What `wall` offers

| Member | Use |
|---|---|
| `config`, `place`, `format`, `panel` | The settings, where the wall hangs, and helpers for local dates, units, and numbers |
| `now()` | The time. Jobs and `items()` use this, so tests can choose the moment |
| `job(id, { every, whileOff, timeout }, run)` | Work on a timer. One run at a time, 60 s at most unless `timeout` says otherwise. Errors make it wait longer each time, and the dashboard shows the message. It pauses while the wall is off, unless `whileOff: true`. `job.refresh()` runs it soon |
| `screen(id, spec)` | Something to show. See below |
| `signal(id, { name, type, unit, choices })` | A fact for automations and conditions: `set(true)`, or `set(undefined)` when you do not know |
| `action(id, { name, input, hook, run })` | Something to do, from the dashboard, an automation, or a web hook |
| `options(id, search)` | A searchable list for `field.pick` |
| `theme(id, spec)`, `transition(id, spec)` | Looks. See below |
| `fetch.json`, `fetch.text`, `fetch.bytes` | The web. See below |
| `pictures.load`, `pictures.animation` | Logos, photos, and GIFs, resized for the wall |
| `storage.get(key, schema)`, `set`, `delete` | Small things to remember after a restart |
| `needs(message)` | Says what is missing. Only in `setup()` |
| `onStop(run)`, `stopping` | Close sockets here. Only in `setup()` |
| `log.info`, `log.warn`, `log.error` | Messages for the dashboard. Do not log personal data |

Throw an error with a plain sentence when a job fails: `throw new Error('The calendar link does not work any more.')`.
People read it in the dashboard.

`place.located` is false until the user sets a location. A plugin that cannot work without one says so in `setup()`:
`if (!wall.place.located) wall.needs('Set where your wall hangs, under Settings.')`. Use `place.rough` (rounded to about 1 km) for outside
services. `place.latitude` and `longitude` are exact and should stay in the house.

### Dates and units

`format` uses the time zone, units, and language of the home: `local(when)`, `instant(date, time)`, `time`, `shortTime`
(`7:30p`), `clock` (`7:30`), `weekday`, `month`, `date`, `day` (`Today`, `Tomorrow`, `Fri`, `Jan 9`), `daysUntil`,
`until` (`in 5 min`), `ago`, `temperature(celsius)`, `distance(km)`, `speed(kmh)`, `altitude(feet)`, and
`number(value, digits)`. There are also `addDays`, `nextDate`, `yearsSince`, `insideDates`, `sunElevation`, and
`isSunUp`. A time zone other than that of the home: `createFormat({ ...place, timezone })`.

### Fetching

```ts
await wall.fetch.json(url, schema, { query: { team: 4 }, maxAge: '5m', staleFor: '1d' });
```

- `maxAge` answers from memory for that long. `staleFor` still uses the old answer for that long when the source fails.
- The fetcher waits its turn for each host, obeys `Retry-After`, sends `If-None-Match`, and stops after 15 s.
- Answers with a login header, a secret, or `private: true` stay in memory and never reach the disk. Use `private: true`
  for anything personal, such as a calendar.
- `headers`, `method`, and `body` (an object becomes JSON) work as you expect.

Ask as rarely as the screen allows, and more often only while it matters. `every` can be a function:

```ts
wall.job('scores', { every: () => (live() ? '20s' : '15m') }, async () => { ... });
```

### Sockets and other protocols

Some devices push news over a WebSocket or UDP. Open the connection in a job that runs every minute and returns at once
when the connection is alive. Close it in `wall.onStop`. In an event handler, change your own state, set signals, raise
alerts, or call `job.refresh()`. Do not call `wall.fetch` in the handler: the run that opened the socket is over. Declare
`home` in `network` when you reach devices in the house, also when you use your own socket.

## Screens

```ts
const games = wall.screen<Game>('games', {
  name: 'Games',
  summary: 'Scores and start times of your teams.',
  seconds: 12,
  samples: [{ name: 'Live', data: example, now: '2026-12-26T01:30:00Z' }],
  items: () => current().map((game) => ({ id: game.id, data: game })),
  render: (canvas, { data, t, now, seconds, format, theme, clock }) => { ... },
});
games.alert(game, { id: game.id, seconds: 20, cooldown: '10m' });
```

- **`items()`** says what there is to show now, best first. It must be quick. Each item is one page. The playlist shows a
  few on each turn, and the ones that waited longest come first. An item can bring its own `seconds`. While a page
  shows, its data is read again every second, so a score changes in place. Keep the same `id` for the same thing.
- **`render()`** draws one item on a 128 by 64 canvas. `t` is the time in seconds since the page came up. `clock` is a
  short time to show in a corner if there is room, or `null`.
- **`samples`** are the previews in the dashboard and the pictures that tests draw. Give at least two: a normal one and
  the worst one, with long names, large numbers, and missing parts. Use invented people and public places.
- **`background: 'none'`** keeps themes away from pages that fill the whole wall, such as photos.
- **`still: true`** says that the page does not move between two seconds: its picture follows only from `data`, the
  theme, and the time to the second (the clock and `t`). The server then draws it when the second of the clock or of `t`
  changes, and at once when `items()` gives a new item, instead of 12 times a second. What changes inside a second, such as a bar that follows the
  time more finely or data that you change without giving a new item, shows up to a second late. Use
  `still: { after: 1 }` for a page that only comes in during its first second. Leave it out when the page moves between
  seconds, for example when it scrolls a text or pulses a dot. `pnpm check:plugin` draws every sample of such a page 12
  times a second over the time of the page (`seconds`, or 10 s) and says when two pictures inside one second differ.
- **`card()`** is optional, and only for a page that looks like the clock or the weather now. It returns values that the
  wall draws itself, or `undefined` to stream the page. `render()` still draws the previews, and the page on walls that
  do not know cards. Text must be plain ASCII of at most 24 characters. `until` is the moment from which the values are
  no longer right: from then on, `items()` must return new values or nothing. The page ends when `items()` no longer
  returns its item. See [Cards](design.md#cards).
- **`alert()`** interrupts the rotation. Use it for things that matter in this minute: a goal, a doorbell, a storm. The
  same `id` is not shown again during the `cooldown` (10 minutes unless you say otherwise). `priority: 'urgent'` also
  lights up a wall that is off, so keep it for danger.

### Drawing for LEDs

The panel has 128 by 64 large, bright dots, and people look at it from across the room.

- **One hero.** One number or name is large. Two to four short lines support it. If you need more, make two pages.
- **Black is your friend.** Leave the background empty: unlit dots give the best contrast, and holiday themes show
  through. Avoid large bright areas.
- **Text is legible from size, not from cleverness.**

  | Font | Capital height | For |
  |---|---|---|
  | `4xl`, `3xl` | 25, 19 | The time, a temperature, a score |
  | `2xl`, `xl`, `lg` | 14, 12, 11 | The main value or name |
  | `md` | 8, bold | Names and titles. The default |
  | `thin` | 8 | Second lines |
  | `sm` | 6 | Labels and headers, best in capitals |
  | `xs` | 5 | Tiny notes, best in capitals and digits |

- `y` is the top of the capital letters. Letters such as "g" reach 1 to 7 rows lower, so leave two free rows between
  lines. Keep one or two columns free at the sides.
- **Colours.** Use `theme.text`, `theme.accent`, `theme.second`, `theme.soft`, and `theme.dim`, so that a holiday can
  recolour your page. Keep colours that carry meaning: `red` for bad, `green` for good, `amber` for soon. Team and brand
  colours are often too dark for LEDs: pass them through `readable(color)`. Never write text in a colour darker than
  `dim`.
- **Long text.** Use `max` to cut with dots, `marquee` to scroll one line, `pickFont` to choose the largest font that
  fits, and `paragraph` or `wrap` for several lines. `marqueeSeconds` tells how long a page needs.
- **Movement.** Small and slow. An entrance is finished after about one second:
  `const enter = ease.out(during(t, 0, 0.6))`. Nothing may flash more than three times a second. All movement comes from
  `t`, never from counting calls.
- **Speed.** Drawing one picture should take a few milliseconds. Do heavy work in the job and keep the result.

Tools for drawing: `text`, `marquee`, `paragraph`, `rect`, `frame`, `pill`, `line`, `path`, `circle`, `ring`, `arc`
(turns from 0 to 1, clockwise from the top), `polygon`, `gradient`, `pixel`, `dot` (between pixels, for smooth movement),
`glow`, `draw` (a picture, with `tint`, `flip`, `scale`, `alpha`), and `region`, which gives a smaller canvas with its
own corner. Ready-made parts: `header`, `badge`, `meter`, `spark` (a small chart), `notice`, `pager`, and the 7 by 7
`icons`. Make your own pictures with `sprite(rows, { X: '#ff0000' })`.

`header(canvas, { title, icon, color, aside })` returns 11, the first free row.

## Actions and web hooks

```ts
wall.action('say', {
  name: 'Show a message',
  input: z.object({ text: field.text('Message', { max: 200 }) }),
  hook: { guide: 'Send a text from a phone shortcut.', example: { text: 'Dinner is ready' } },
  run: ({ text }, { source, signal }) => { ... },
});
```

The `input` becomes a form in the dashboard. With `hook`, a phone or script can also call the action:

```sh
curl -H "Authorization: Bearer $KEY" --json '{"text":"Dinner is ready"}' \
  http://localhost:8771/hooks/messages/say
```

The user makes a key for one hook in the dashboard. A key can also fix some of the input, for example the person that a
phone belongs to. What `run` returns becomes the JSON answer. Without `hook`, only the dashboard and automations can
run the action.

## Themes and transitions

A theme recolours pages and draws behind and around them. The wall picks the theme whose dates include today, unless the
user chooses one.

```ts
wall.theme('harvest-moon', {
  name: 'Harvest moon',
  palette: { accent: '#ffb347', second: '#ff7f50' },
  dates: (year) => [{ from: `${year}-09-20`, to: `${year}-09-26` }],
  background: (canvas, { t }) => { ... },
  decorate: (canvas, { t, content }) => { ... },
});
```

- A wall with a key can [keep a theme](design.md#stored-themes) and draw it itself. For that, a theme must look right as
  a loop of 30 seconds, look the same for a whole hour, and never move or recolour what it puts on letters, such as
  settled snow, or right beside them. Whatever moves must leave out the dots that touch one of the page's own, also at a
  corner, and no others; `content.has(x, y)` tells where those are. What moves in the `background` shines through faint
  letters, so keep it dark, or so small that at most 40 dots change. A theme may use `t` for movement, `now` only for
  the hour or the day, and few enough moving dots to fit in 764 KB. The log says when a theme does not qualify. It still
  works: the server then sends the finished pictures.
- A page that a wall [draws itself](design.md#cards) gets the `palette`, and the theme around it when the wall keeps
  that theme. Nothing settles on its letters, because the server does not know where the wall draws them.
- `background` is drawn behind the page. The engine dims it and clears a dark edge around letters. Dark, calm, and nearly
  still works best.
- `decorate` is drawn on top, but never over the page's own pixels. `content.has(x, y)` tells where they are, so snow can
  settle on letters. Use it for a few small things that move.
- `dates` gives full dates for that year. The shortest range wins when several themes fit.

A transition draws the way from one picture to the next: `part` goes from 0 (only the old picture) to 1 (only the new
one), in at most 3 seconds.

## Testing

Put tests next to the plugin, in `index.test.ts`:

```ts
import { hostPlugin } from '@flightdeck/engine/testing';
import { expect, it } from 'vitest';
import astronauts from './index.ts';

it('shows the first names', async () => {
  const host = hostPlugin(astronauts, {
    config: { most: 1 },
    now: '2026-12-25T18:00:00Z',
    answer: ({ url }) =>
      url.pathname === '/people.json' ? { people: [{ name: 'Ada', craft: 'ISS' }] } : undefined,
  });
  await host.run('people');
  expect(host.items('now')).toEqual([{ id: 'now', data: ['Ada'] }]);
});
```

`answer` replaces the network: return an object, a string, a `Response`, or `undefined` for a 404. The host also has
`act`, `search`, `signal`, `alerts`, `requests`, `logs`, `setNow`, `store`, `render`, `card`, and `stop`.

Test what can really go wrong: a missing field in the feed, a time zone around midnight, old data, an alert that must
come once, and a source that fails.

| Command | Does |
|---|---|
| `pnpm check:plugin <id>` | Format, types, lint, tests, the plugin contract, and a contact sheet of every sample |
| `pnpm sheet <id>` | Only the contact sheet: `contact-sheets/<id>.png`. `--at 0,0.5,3` shows several moments, `--theme looks/snow` adds a theme, `--metric` changes the units |
| `pnpm try <id>` | Runs the jobs once against the real services, and prints and draws what comes out. `-c '{"most":2}'` gives settings |

**Look at the contact sheet.** A test can say that text fits. Only you can say that the page looks good.

The contract test draws every sample at several moments, in Chicago, in London with metric units, and without a location.
It fails when a drawing throws, differs between two calls, runs off the wall, puts one text on another, uses text that is
too dark, shows almost nothing, flashes, or is slow. For themes it also checks dates and the contrast of text.
