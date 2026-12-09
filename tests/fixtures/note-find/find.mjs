import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function findNotes(folder, query = '') {
  const needle = query.trim().toLowerCase();
  const entries = await readdir(folder, { withFileTypes: true });
  const notes = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const body = await readFile(join(folder, entry.name), 'utf8');
    const title = body.match(/^#[ \t]+([^\r\n]+)$/m)?.[1].trim() || basename(entry.name, '.md');
    if (title.toLowerCase().includes(needle)) notes.push({ title, file: entry.name });
  }

  return notes.sort((a, b) => a.title.localeCompare(b.title) || a.file.localeCompare(b.file));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const notes = await findNotes('notes', process.argv.slice(2).join(' '));
    for (const note of notes) console.log(note.title + '\t' + note.file);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
