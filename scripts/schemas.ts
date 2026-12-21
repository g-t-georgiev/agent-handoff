// Writes schema/team.schema.json and schema/hub.schema.json from the zod
// schemas in src/core/team/schema.ts. Run after changing them: bun run schemas
// (a test fails while the files are out of date).

import fs from 'node:fs/promises';
import path from 'node:path';
import { jsonSchemas } from '../src/core/team/schema.ts';

const dir = path.join(import.meta.dirname, '..', 'schema');
await fs.mkdir(dir, { recursive: true });
const { team, hub } = jsonSchemas();
await fs.writeFile(path.join(dir, 'team.schema.json'), `${JSON.stringify(team, null, 2)}\n`);
await fs.writeFile(path.join(dir, 'hub.schema.json'), `${JSON.stringify(hub, null, 2)}\n`);
console.log('Wrote schema/team.schema.json and schema/hub.schema.json.');
