import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

// Only the test transport imports this file. Exercise real files in the cwd
// supplied to the harness, with a deterministic edit and no model or network.
export function fixtureEdits(prompt) {
  if (prompt.includes('fixture:implement-body')) {
    const file = 'find.mjs';
    const before = readFileSync(file, 'utf8');
    const next = before
      .replace(
        'if (title.toLowerCase().includes(needle)) notes.push({ title, file: entry.name });',
        'const titleMatch = title.toLowerCase().includes(needle);\n    if (titleMatch || body.toLowerCase().includes(needle)) notes.push({ title, file: entry.name, rank: titleMatch ? 0 : 1 });',
      )
      .replace(
        'return notes.sort((a, b) => a.title.localeCompare(b.title) || a.file.localeCompare(b.file));',
        'return notes.sort((a, b) => a.rank - b.rank || a.title.localeCompare(b.title) || a.file.localeCompare(b.file)).map(({ title, file }) => ({ title, file }));',
      );
    if (next === before) throw Error('Unexpected Note Find fixture');
    writeFileSync(file, next);
  }
  if (prompt.includes('fixture:write-tests'))
    writeFileSync(
      'body-search.test.mjs',
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { mkdtemp, writeFile, rm } from 'node:fs/promises';",
        "import { tmpdir } from 'node:os';",
        "import { join } from 'node:path';",
        "import { findNotes } from './find.mjs';",
        "test('title matches precede body-only matches', async (t) => {",
        "  const dir = await mkdtemp(join(tmpdir(), 'note-search-'));",
        '  t.after(() => rm(dir, { recursive: true, force: true }));',
        "  await writeFile(join(dir, 'a.md'), '# A meeting\\nBring coffee.');",
        "  await writeFile(join(dir, 'z.md'), '# Z coffee');",
        "  assert.deepEqual((await findNotes(dir, 'COFFEE')).map(x => x.file), ['z.md', 'a.md']);",
        '});',
        '',
      ].join('\n'),
    );
  // The agent runs the project's own test script where it was started and keeps what it printed.
  if (prompt.includes('fixture:project-test'))
    writeFileSync('test-output.txt', execFileSync('npm', ['test', '--silent'], { encoding: 'utf8' }));
  if (prompt.includes('fixture:partial')) writeFileSync('partial.txt', 'Work so far\n');
  if (prompt.includes('fixture:revise')) writeFileSync('revision.txt', 'Second turn\n');
  // A write into a directory the worktree has only as a link to the developer's checkout.
  if (prompt.includes('fixture:through-link')) writeFileSync('cache/from-agent.txt', 'Written through the link\n');
  if (prompt.includes('fixture:commit')) {
    const opts = ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', '-c', 'commit.gpgsign=false'];
    execFileSync('git', [...opts, 'add', '-A']);
    execFileSync('git', [...opts, 'commit', '-qm', 'Fixture commit']);
  }
}
