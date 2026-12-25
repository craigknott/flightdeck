import { describe, expect, it } from 'vitest';
import { field, z } from '../src/index.ts';

const config = z.object({
  title: field.text('Title'),
  token: field.secret('Token'),
  on: field.toggle('On', { fallback: true }),
  size: field.number('Size', { fallback: 3, min: 1, max: 10 }),
  look: field.choice('Look', { plain: 'Plain', fancy: 'Fancy' }, { fallback: 'plain' }),
  teams: field.picks('Teams', 'teams'),
  color: field.color('Colour'),
  from: field.time('From', { fallback: '22:00' }),
  birthday: field.date('Birthday'),
  where: field.coordinates('Where'),
  people: field.list('People', z.object({ name: field.text('Name'), token: field.secret('Token') })),
  night: field.group('Night', { days: field.days('Days', { fallback: [6, 7] }) }),
});

describe('config fields', () => {
  it('need no answers to start with', () => {
    expect(config.parse({})).toEqual({
      title: '',
      token: '',
      on: true,
      size: 3,
      look: 'plain',
      teams: [],
      color: '',
      from: '22:00',
      birthday: '',
      where: null,
      people: [],
      night: { days: [6, 7] },
    });
  });

  it('describe themselves for the settings form', () => {
    const schema = z.toJSONSchema(config, { io: 'input' }) as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(schema.properties.token).toMatchObject({ title: 'Token', secret: true });
    expect(schema.properties.look).toMatchObject({
      labels: { plain: 'Plain', fancy: 'Fancy' },
      enum: ['plain', 'fancy'],
    });
    expect(schema.properties.teams).toMatchObject({ options: 'teams', type: 'array' });
    expect(schema.properties.from).toMatchObject({ widget: 'time' });
  });

  it('refuse wrong answers', () => {
    const wrong = (value: object) => config.safeParse(value).success;
    expect(wrong({ size: 11 })).toBe(false);
    expect(wrong({ size: 2.5 })).toBe(false);
    expect(wrong({ look: 'odd' })).toBe(false);
    expect(wrong({ from: '24:00' })).toBe(false);
    expect(wrong({ birthday: '2026-13-01' })).toBe(false);
    expect(wrong({ color: 'red' })).toBe(false);
    expect(wrong({ where: { latitude: 91, longitude: 0 } })).toBe(false);
    expect(wrong({ birthday: '12-25', color: '#ffaa14', from: '07:30' })).toBe(true);
  });
});

describe('fallback answers', () => {
  it('are filled in like any other answer', () => {
    const list = z.object({
      people: field.list(
        'People',
        z.object({ name: field.text('Name', { fallback: 'Someone' }), token: field.secret('Token') }),
        {
          fallback: [{}],
        },
      ),
    });
    expect(list.parse({})).toEqual({ people: [{ name: 'Someone', token: '' }] });
  });

  it('must be real dates', () => {
    const birthday = z.object({ date: field.date('Date') });
    expect(birthday.safeParse({ date: '2026-02-31' }).success).toBe(false);
    expect(birthday.safeParse({ date: '02-29' }).success).toBe(true);
    expect(birthday.safeParse({ date: '' }).success).toBe(true);
  });
});
