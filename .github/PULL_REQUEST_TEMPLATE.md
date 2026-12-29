## Summary

Describe what changed and why.

## Visuals (if applicable)

Attach screenshots or plugin contact sheets (`contact-sheets/<id>.png`) for screen, theme, or dashboard changes.

## Verification

- [ ] `pnpm verify` passed (formatting, lint, typecheck, dashboard build, Vitest, Playwright E2E, model checks)
- [ ] Zero comments added to `.ts`, `.tsx`, `.js`, or `.mjs` files (`local/no-comments`)
- [ ] For plugin changes: `pnpm check:plugin <id>` passed and contact sheet inspected
- [ ] For firmware shell script changes: `for s in firmware/backup.sh firmware/flash.sh firmware/restore.sh; do bash -n "$s" || exit 1; done` passed
- [ ] No secrets, personal coordinates, or generated artifacts included
