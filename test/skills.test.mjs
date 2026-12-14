import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkCoverage } from '../scripts/check-skills.mjs';
import { readSkills, skillFiles } from '../src/shared/skills.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const skills = readSkills(root);
const tools = skills.flatMap(skill => skill.tools.map(({ tool }) => ({ name: tool })));
const app = { name: 'app_get_bootstrap', _meta: { ui: { visibility: ['app'] } } };

test('coverage follows model visibility, including shared and previously unknown tools', () => {
  assert.deepEqual(checkCoverage('codex', skills, [...tools, app]),
    { skills: 7, covered: 15, model: 15, appOnly: 1 });
  for (const extra of [{ name: 'new_action' }, { name: 'new_action', _meta: { ui: { visibility: ['app', 'model'] } } }]) {
    assert.throws(() => checkCoverage('codex', skills, [...tools, extra]), /missing skill guidance for new_action/);
  }
  assert.throws(() => checkCoverage('codex', skills, tools.filter(t => t.name !== 'slack_bind_conversation')),
    /unknown or private tool.*slack_bind_conversation/);
});

test('only actionable bullets count, even when another skill still references a tool', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidebar-skill-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of skillFiles) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(dir, file));
  }
  const file = path.join(dir, 'skills/slack-inbox/SKILL.md');
  const original = fs.readFileSync(file, 'utf8');
  const bullet = original.match(/^- `slack_read_messages` .+$/m)[0];
  for (const replacement of ['', '<!--\n' + bullet + '\n-->', '```\n' + bullet + '\n```', 'See `slack_read_messages`.']) {
    fs.writeFileSync(file, original.replace(bullet, replacement));
    assert.throws(() => checkCoverage('codex', readSkills(dir), tools), /missing skill guidance for slack_read_messages/);
  }
});

test('a private action, a typo, duplicate ownership or a skill with no workflow fails validation', () => {
  for (const ref of ['app_get_bootstrap', 'slack_search_messsages']) {
    const edited = structuredClone(skills);
    edited[0].body += '\nTry `' + ref + '`.';
    assert.throws(() => checkCoverage('codex', edited, [...tools, app]), /unknown or private reference/);
  }
  const duplicate = structuredClone(skills);
  duplicate[0].tools.push(skills[1].tools[0]);
  assert.throws(() => checkCoverage('codex', duplicate, tools), /Duplicate skill ownership/);
  const empty = structuredClone(skills);
  empty[0].tools = [];
  assert.throws(() => checkCoverage('codex', empty, tools), /no tool guidance/);
});

test('Claude chat checks the actual guidance attached to every available operation', () => {
  const chat = skills.flatMap(({ name, tools }) => tools.filter(({ tool }) => tool !== 'slack_bind_conversation')
    .map(({ tool, instruction }) => ({ name: tool, description: '[' + name + '] ' + instruction })));
  assert.equal(checkCoverage('claude-desktop', skills, chat).model, 14);
  chat[0].description = '';
  assert.throws(() => checkCoverage('claude-desktop', skills, chat), /Missing Claude chat guidance/);
});
