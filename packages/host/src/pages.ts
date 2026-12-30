export interface PageAction {
  readonly href: string;
  readonly label: string;
}

export interface PageContent {
  readonly title: string;
  readonly heading: string;
  readonly message?: string;
  readonly action?: PageAction;
}

const htmlEscapes: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => htmlEscapes[char] ?? char);
}

const pageStyle = [
  ':root{color-scheme:dark}',
  'body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#0b0d10;color:#e6edf3;font:16px/1.5 system-ui,-apple-system,sans-serif}',
  'main{max-width:24rem;width:100%;padding:24px;border:1px solid #262c36;border-radius:8px;background:#12161c}',
  'h1{margin:0 0 12px;font-size:1.125rem;font-weight:600}',
  'p{margin:0 0 16px;color:#9da7b3}',
  'a{display:inline-block;padding:8px 14px;border-radius:6px;background:#f59e0b;color:#0b0d10;font-weight:600;text-decoration:none}',
].join('');

export function renderPage(content: PageContent): string {
  const title = escapeHtml(content.title);
  const heading = escapeHtml(content.heading);
  const message = content.message === undefined ? '' : `<p>${escapeHtml(content.message)}</p>`;
  const action =
    content.action === undefined
      ? ''
      : `<a href="${escapeHtml(content.action.href)}">${escapeHtml(content.action.label)}</a>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>${pageStyle}</style></head><body><main><h1>${heading}</h1>${message}${action}</main></body></html>`;
}

export function signInPage(): string {
  return renderPage({
    title: 'Flightdeck',
    heading: 'Flightdeck',
    action: { href: '/sign-in', label: 'Sign in' },
  });
}

export function startAgainPage(): string {
  return renderPage({
    title: 'Sign in',
    heading: 'That did not work. Start again.',
    action: { href: '/sign-in', label: 'Start again' },
  });
}

export function noInvitationPage(): string {
  return renderPage({
    title: 'No invitation',
    heading: 'You have no invitation',
  });
}

export function notFoundPage(): string {
  return renderPage({
    title: 'Not found',
    heading: 'Page not found.',
  });
}

export function methodNotAllowedPage(): string {
  return renderPage({
    title: 'Not allowed',
    heading: 'Method not allowed.',
  });
}

export function busyPage(): string {
  return renderPage({
    title: 'Sign in',
    heading: 'Sign in is busy.',
    message: 'This page tries again by itself in a few seconds.',
  });
}

export function homeStartingPage(): string {
  return renderPage({
    title: 'Starting your home',
    heading: 'Your home is starting. Try again shortly.',
    action: { href: '/sign-in', label: 'Try again' },
  });
}

export function noRoomPage(): string {
  return renderPage({
    title: 'No room right now',
    heading:
      'This Flightdeck service has no room for a new home right now. Your invitation is kept. Try again later.',
  });
}
