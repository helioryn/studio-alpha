#!/usr/bin/env node
// Archive completed/done rows from the Active table of work/ledger.md into work/ledger-archive.md.
// Usage: node scripts/ledger-archive.mjs [--apply]   (dry-run by default)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const apply = process.argv.includes('--apply');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ledgerPath = path.join(root, 'work/ledger.md');
const archivePath = path.join(root, 'work/ledger-archive.md');

const lines = fs.readFileSync(ledgerPath, 'utf8').split('\n');
const start = lines.findIndex((l) => l.trim() === '## Active');
if (start === -1) throw new Error('Active section not found');
let end = lines.length;
for (let i = start + 1; i < lines.length; i++) {
  if (lines[i].startsWith('## ')) { end = i; break; }
}

const archiveHeader = '# Studio ledger archive — completed tasks\n\nMoved from the `work/ledger.md` Active table. Full outcome rows are kept here so the live ledger stays short. Table columns match the live ledger.\n\n| ID | Task | Projects | Owner | Status | Next step / link |\n| --- | --- | --- | --- | --- | --- |\n';
let archive = fs.existsSync(archivePath) ? fs.readFileSync(archivePath, 'utf8') : archiveHeader;
const archivedIds = new Set([...archive.matchAll(/^\| (T-\d{8}-\d+) \|/gm)].map((m) => m[1]));

const keep = [];
const moved = [];
for (let i = start; i < end; i++) {
  const l = lines[i];
  if (l.startsWith('| T-')) {
    const cols = l.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    const status = (cols[4] || '').toLowerCase();
    const id = cols[0];
    if (/^(completed|done)\b/.test(status)) {
      if (archivedIds.has(id)) { /* already archived: drop from active */ }
      else { moved.push(l); archivedIds.add(id); }
      continue;
    }
  }
  keep.push(l);
}

console.log(`Active rows moved to archive: ${moved.length}`);
console.log(moved.map((l) => '  ' + l.split('|')[1].trim()).join('\n'));
if (!apply) { console.log('(dry run — pass --apply to write)'); process.exit(0); }

const outLines = [...lines.slice(0, start), ...keep, ...lines.slice(end)];
fs.writeFileSync(ledgerPath, outLines.join('\n'));
fs.writeFileSync(archivePath, archive.replace(/\n*$/, '\n') + moved.join('\n') + '\n');
console.log('Ledger and archive written.');
