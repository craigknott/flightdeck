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
  'main{max-width:24rem;width:100%;padding:24px;border:1px solid #262c36;border-radius:8px;background:#12161c;box-sizing:border-box}',
  'h1{margin:0 0 12px;font-size:1.125rem;font-weight:600}',
  'p{margin:0 0 16px;color:#9da7b3}',
  'p.error{color:#f87171}',
  'a{display:inline-block;padding:8px 14px;border-radius:6px;background:#f59e0b;color:#0b0d10;font-weight:600;text-decoration:none}',
  'form{display:grid;gap:12px}',
  'label{font-size:0.875rem;font-weight:600;color:#e6edf3}',
  'input[type="text"]{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #30363d;border-radius:6px;background:#0b0d10;color:#e6edf3;font:inherit}',
  'button{padding:9px 14px;border:0;border-radius:6px;background:#dc2626;color:#fff;font:inherit;font-weight:600;cursor:pointer}',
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

export function tooManyRequestsPage(): string {
  return renderPage({
    title: 'Too many requests',
    heading: 'Too many sign-in attempts.',
    message: 'Wait a moment and try again.',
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

export function deleteHomePage(): string {
  return renderPage({
    title: 'Delete my home',
    heading: 'Delete my home',
    message:
      "This deletes your home with its settings and its walls' keys, and your account at this service. The name of your home is never given out again, and it cannot be undone.",
    action: { href: '/delete/sign-in', label: 'Sign in to continue' },
  });
}

export function deleteStartAgainPage(): string {
  return renderPage({
    title: 'Delete my home',
    heading: 'That did not work. Start again.',
    action: { href: '/delete', label: 'Start again' },
  });
}

export function noHomeForAccountPage(): string {
  return renderPage({
    title: 'No home',
    heading: 'There is no home for this account',
  });
}

export interface DeleteConfirmContent {
  readonly home: string;
  readonly homeAddress: string;
  readonly csrf: string;
  readonly error?: string;
}

export function deleteConfirmPage(content: DeleteConfirmContent): string {
  const title = escapeHtml('Delete my home');
  const heading = escapeHtml('Delete my home');
  const address = escapeHtml(content.homeAddress);
  const home = escapeHtml(content.home);
  const csrf = escapeHtml(content.csrf);
  const error =
    content.error === undefined ? '' : `<p class="error" role="alert">${escapeHtml(content.error)}</p>`;
  const body = `<p>Home address: ${address}. Type the name of your home (${home}) to delete it permanently.</p>${error}<form method="post" action="/delete/confirm"><label for="home-name">Name of your home</label><input id="home-name" name="name" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" required><input type="hidden" name="csrf" value="${csrf}"><button type="submit">Delete my home for good</button></form>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>${pageStyle}</style></head><body><main><h1>${heading}</h1>${body}</main></body></html>`;
}

export function homeDeletedPage(): string {
  return renderPage({
    title: 'Home deleted',
    heading: 'Your home is deleted',
  });
}

export function deleteFailedPage(): string {
  return renderPage({
    title: 'Delete my home',
    heading: 'Your home could not be deleted. Try again',
    action: { href: '/delete', label: 'Try again' },
  });
}
