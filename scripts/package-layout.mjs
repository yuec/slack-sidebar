// What the build puts in every host's package, besides the files the host's
// profile names (src/hosts/*.mjs). All of it is built, so git ignores it.
import { skillFiles } from '../src/shared/skills.mjs';

export const packageEntries = ['src/server/mcp-server.mjs', 'src/sidecar/realtime-sidecar.mjs'];
export const packageShared = ['dist/app.html', 'assets/logo.svg', 'LICENSE', ...skillFiles];
