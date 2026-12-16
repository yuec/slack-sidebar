import { statSync } from 'node:fs';

// Preloaded only by Antigravity's native MCP and Sidecar commands. Their
// lifetimes are independent: closing one pane must not stop the listener.
const owner = process.ppid;
if (owner <= 1) process.exit(0);

// The installer can move the old cwd to .install-*/previous and recreate
// the exact same path and version. Check the files at the original absolute
// paths, including in-place replacements of the active entry point.
const files = [new URL('../../plugin.json', import.meta.url), new URL(import.meta.url), process.argv[1]];
function installation() {
  return files.map(file => {
    const { dev, ino, size, mtimeNs } = statSync(file, { bigint: true });
    return [dev, ino, size, mtimeNs].join(':');
  }).join('/');
}

const original = installation();
const watch = setInterval(() => {
  try {
    if (process.ppid === owner && installation() === original) return;
  } catch {
    // The previous installation is already gone.
  }
  clearInterval(watch);
  // Use this process's normal shutdown handler to close OAuth, release its
  // claims and its own lock. Never signal the PID read from a shared lock.
  process.kill(process.pid, 'SIGTERM');
}, 1000);
watch.unref();
