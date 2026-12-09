import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { findNotes } from './find.mjs';

test('lists Markdown titles in order, falling back to the filename', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'note-find-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(join(folder, 'ideas.md'), '# Coffee ideas\n');
  await writeFile(join(folder, 'Archive.md'), 'A note without a heading.');
  await writeFile(join(folder, 'scratch.txt'), 'Skip this file.');
  assert.deepEqual(await findNotes(folder), [
    { title: 'Archive', file: 'Archive.md' },
    { title: 'Coffee ideas', file: 'ideas.md' },
  ]);
});

test('matches a title fragment regardless of case', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'note-find-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(join(folder, 'notes.md'), '# Coffee ideas\n');
  assert.deepEqual(await findNotes(folder, 'OFFEE'), [{ title: 'Coffee ideas', file: 'notes.md' }]);
  assert.deepEqual(await findNotes(folder, 'travel'), []);
});
