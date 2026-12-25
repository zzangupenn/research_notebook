#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Replica } from '../app/server/replica.mjs';
const root = path.resolve(process.env.NOTEBOOK_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const config = JSON.parse(fs.readFileSync(path.join(root, 'config/replica.json'), 'utf8'));
const replica = new Replica({ root, config });
const [command, id, destination] = process.argv.slice(2);
if (command === 'list') console.log(JSON.stringify(replica.listBackups(), null, 2));
else if (command === 'export' && id && destination) console.log(replica.exportBackup(id, path.resolve(destination)));
else if (command === 'bootstrap') console.log(JSON.stringify(await replica.bootstrap()));
else { console.error('Usage: notebook-backup.mjs list | export SNAPSHOT NEW_FOLDER | bootstrap'); process.exitCode = 1; }
