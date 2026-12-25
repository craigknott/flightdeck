const full = /^(\d{4})-(\d{2})-(\d{2})$/;
const yearly = /^(\d{2})-(\d{2})$/;

const pad = (value: number, length = 2) => String(value).padStart(length, '0');

const daysIn = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

const isDay = (year: number, month: number, day: number) =>
  month >= 1 && month <= 12 && day >= 1 && day <= daysIn(year, month);

export function isCalendarDate(text: string): boolean {
  const dated = full.exec(text);
  if (dated) return isDay(Number(dated[1]), Number(dated[2]), Number(dated[3]));
  const monthly = yearly.exec(text);
  return monthly !== null && isDay(2028, Number(monthly[1]), Number(monthly[2]));
}

export const isFullDate = (text: string): boolean => full.test(text) && isCalendarDate(text);

export function inYear(monthDay: string, year: number): string {
  const [month = 1, day = 1] = monthDay.slice(-5).split('-').map(Number);
  return `${pad(year, 4)}-${pad(month)}-${pad(Math.min(day, daysIn(year, month)))}`;
}

export function nextDate(
  date: string,
  today: string,
  options: { yearly?: boolean } = {},
): string | undefined {
  if (!isCalendarDate(date)) return undefined;
  if (isFullDate(date) && !options.yearly) return date >= today ? date : undefined;
  const year = Number(today.slice(0, 4));
  const candidate = inYear(date, year);
  return candidate >= today ? candidate : inYear(date, year + 1);
}

export function yearsSince(date: string, on: string): number | undefined {
  return isFullDate(date) ? Number(on.slice(0, 4)) - Number(date.slice(0, 4)) : undefined;
}

export function insideDates(date: string, from: string, to: string): boolean {
  if (isFullDate(from) && isFullDate(to)) return date >= from && date <= to;
  const [day, start, end] = [date.slice(-5), from.slice(-5), to.slice(-5)];
  return start <= end ? day >= start && day <= end : day >= start || day <= end;
}

export function addDays(date: string, days: number): string {
  const [year = 1970, month = 1, day = 1] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}
