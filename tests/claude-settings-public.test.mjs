// tests/claude-settings-public.test.mjs — the tracked .claude/settings.json
// ships with this public fork, so it carries the SessionStart hook only.
// Machine permission rules go in the gitignored .claude/settings.local.json;
// the fewer-permission-prompts skill writes to the tracked file by design,
// which is how they leaked here once (6fa243f8).
import { readFileSync } from 'fs';
import { join } from 'path';
import { pass, fail, ROOT } from './helpers.mjs';

console.log('\n.claude/settings.json — public, hook-only');

const settings = JSON.parse(readFileSync(join(ROOT, '.claude', 'settings.json'), 'utf-8'));

if (!('permissions' in settings)) {
  pass('.claude/settings.json has no permissions block');
} else {
  fail('machine permission rules belong in gitignored .claude/settings.local.json; this fork is public');
}

const commands = (settings.hooks?.SessionStart ?? [])
  .flatMap((entry) => entry?.hooks ?? [])
  .map((hook) => hook?.command ?? '');
if (commands.some((cmd) => cmd.includes('.claude/hooks/ingest-changelog.mjs'))) {
  pass('.claude/settings.json keeps the ingest-changelog SessionStart hook');
} else {
  fail('.claude/settings.json lost the ingest-changelog SessionStart hook (c2241b19)');
}
