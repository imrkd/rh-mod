import { expect, test } from 'claude-code/testing';
import { compact, modelLabel } from './hooks/run-reading.js';

test('Claude receives the files a project-folder agent edited', () => {
  const agent = { id: 'w1', turnId: 3, harness: 'Codex', brief: 'Review the export', state: 'done', turns: [{ message: 'Review', reply: 'Done.' }] };
  const projectEdits = { files: ['src/agents.ts'], fileCount: 1, note: 'This agent ran in the project folder, so these edits are already in the checkout.' };
  expect(compact({ ...agent, projectEdits }).projectEdits).toEqual(projectEdits);
  expect('projectEdits' in compact(agent)).toBe(false);
});

test('a model has one display name wherever it is shown', () => {
  for (const [id, name] of [
    ['gpt-6.2-sol', 'GPT-6.2-Sol'],
    ['Neon', 'Gemini 4 Neon'],
    ['gemini-4-neon', 'Gemini 4 Neon'],
    ['zai/glm-5.3', 'GLM 5.3'],
    ['zai/glm-5', 'GLM 5'],
    ['gemini-3.5-neon', 'Gemini 3.5 Neon'],
    ['relay/gpt-7-ember', 'Ember 7'],
    ['relay/Custom-v2', 'relay/Custom-v2'],
    ['claude-opus-5-5-high', 'Claude Opus 5.5'],
  ]) expect(modelLabel({ model: id })).toBe(name);
  expect(modelLabel({})).toBe('');
});
