export function revisionAfter(current: string, previous: string, next: string): string {
  return current === previous ? next : current;
}
