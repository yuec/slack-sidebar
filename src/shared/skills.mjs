import fs from 'node:fs';
import path from 'node:path';

// The build packs these skills into every host's package, and the checks hold
// each package to this list.
export const skillNames = [
  'slack-diagnostics', 'slack-identity', 'slack-inbox', 'slack-reply',
  'slack-search', 'slack-settings', 'slack-sidebar',
];
export const skillFiles = skillNames.flatMap((name) =>
  ['SKILL.md', 'agents/openai.yaml'].map((file) => 'skills/' + name + '/' + file));

export function readSkills(root) {
  return skillNames.map((name) => {
    const file = path.join(root, 'skills', name, 'SKILL.md');
    const text = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    const header = text.match(/^---\n([\s\S]+?)\n---\n/);
    if (!header) throw new Error('Missing skill front matter in ' + file);
    const body = text.slice(header[0].length)
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, '');
    // Each top-level tool bullet owns one operation. Prose can cross-reference it.
    const tools = Array.from(body.matchAll(/^- `([\w.-]+)` — (\S.*)$/gm),
      ([, tool, instruction]) => ({ tool, instruction: instruction.trim() }));
    return { name, frontmatter: header[1], body, tools };
  });
}
