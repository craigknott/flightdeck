import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const source = (id: string, setup = '', top = '') => `
import { definePlugin, z } from '@flightdeck/sdk';
${top}
export default definePlugin({
  sdk: 1, id: '${id}', name: '${id}', summary: 'Test', icon: 'star', category: 'tools',
  config: z.object({}), setup: (wall) => { ${setup} },
});
`;

export function write(folder: string, id: string, text: string): void {
  mkdirSync(join(folder, id), { recursive: true });
  writeFileSync(join(folder, id, 'index.ts'), text);
}
