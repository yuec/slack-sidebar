import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parse as parseYaml } from 'yaml';
import { readSkills, skillFiles, skillNames } from '../src/shared/skills.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const hosts = ['codex', 'claude-code', 'antigravity', 'claude-desktop'];

function checkFiles(dir) {
  const folders = fs.readdirSync(path.join(dir, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  assert.deepEqual(folders, skillNames, 'Unexpected skill set in ' + dir);
  for (const file of skillFiles) {
    const bytes = fs.readFileSync(path.join(dir, file));
    assert.ok(bytes.equals(fs.readFileSync(path.join(root, file))), 'Skill drift in ' + path.join(dir, file));
  }
  const skills = readSkills(dir);
  for (const { name, frontmatter } of skills) {
    const meta = parseYaml(frontmatter);
    assert.equal(meta.name, name);
    assert.ok(typeof meta.description === 'string' && meta.description.trim(), 'Missing description in ' + name);
    const agent = parseYaml(fs.readFileSync(path.join(dir, 'skills', name, 'agents/openai.yaml'), 'utf8'));
    assert.ok(agent.interface.display_name.trim() && agent.interface.short_description.trim(), name);
  }
  return skills;
}

// Derive the denominator from tools/list. Tools without an explicit visibility
// are model-visible, including new tools whose names use a different prefix.
export function checkCoverage(host, skills, tools) {
  const model = tools.filter((tool) => (tool._meta?.ui?.visibility ?? ['model']).includes('model'));
  const names = new Set(model.map(({ name }) => name));
  const chat = host === 'claude-desktop';
  const available = (name) => !(chat && name === 'slack_bind_conversation');
  const owners = new Map();
  assert.ok(model.length, host + ' returned no model tools');
  for (const skill of skills) {
    const primary = skill.tools.filter(({ tool }) => available(tool));
    assert.ok(primary.length, host + ' has no tool guidance in ' + skill.name);
    for (const { tool, instruction } of primary) {
      assert.ok(names.has(tool), host + ' unknown or private tool in ' + skill.name + ': ' + tool);
      assert.ok(!owners.has(tool), 'Duplicate skill ownership for ' + tool);
      owners.set(tool, { skill: skill.name, instruction });
    }
    for (const [, ref] of skill.body.matchAll(/\b((?:app_|slack_|open_slack_)[a-zA-Z0-9_]+)\b/g)) {
      assert.ok(!ref.startsWith('app_') && (!available(ref) || names.has(ref)),
        host + ' unknown or private reference in ' + skill.name + ': ' + ref);
    }
  }
  const missing = model.filter(({ name }) => !owners.has(name)).map(({ name }) => name);
  assert.ok(!missing.length, host + ' missing skill guidance for ' + missing.join(', '));
  assert.equal(owners.size, model.length, host + ' duplicate MCP tools');
  if (chat) {
    for (const { name, description } of model) {
      const { skill, instruction } = owners.get(name);
      assert.ok(description.includes('[' + skill + '] ' + instruction), 'Missing Claude chat guidance for ' + name);
      assert.ok(!description.includes('slack_bind_conversation'), 'Unsupported binding in ' + name);
    }
  }
  return { skills: skills.length, covered: owners.size, model: model.length, appOnly: tools.length - model.length };
}

async function listTools(dir, host) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-skills-'));
  const client = new Client({ name: 'slack-skill-coverage', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.join(dir, 'src/server/mcp-server.mjs')],
      cwd: dir,
      env: {
        HOME: home, PATH: process.env.PATH,
        SLACK_SIDEBAR_DATA_DIR: home, SLACK_SIDEBAR_HOST: host, SLACK_SIDEBAR_POLL_MODE: 'disabled',
      },
      stderr: 'inherit',
    }));
    const tools = [];
    let cursor;
    do {
      const page = await client.listTools({ cursor });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  } finally {
    await client.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

export async function checkSkills(packages = Object.fromEntries(hosts.map(host => [host, root]))) {
  for (const host of hosts) {
    const dir = path.resolve(root, packages[host]);
    const skills = checkFiles(dir);
    const result = checkCoverage(host, skills, await listTools(dir, host));
    console.log(`${host}: ${result.skills} skills, ${result.covered}/${result.model} model tools (100%), ${result.appOnly} app-only`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await checkSkills();
}
