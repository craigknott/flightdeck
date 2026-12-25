export type Unit = 's' | 'm' | 'h' | 'd';
export type Span = number | `${number}${Unit}`;

const unitMs: Record<Unit, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function toMs(span: Span): number {
  if (typeof span === 'number') return span;
  const match = /^(\d+(?:\.\d+)?)([smhd])$/.exec(span);
  const unit = match?.[2] as Unit | undefined;
  if (!match || !unit)
    throw new Error(`"${span}" is not a length of time. Use a form such as 30s, 5m, 2h or 1d.`);
  return Number(match[1]) * unitMs[unit];
}
