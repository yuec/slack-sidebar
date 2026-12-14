import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const runFile = promisify(execFile);

// Only open web links. Never pass a Slack message to a shell or a custom URL handler.
export async function openInSystemBrowser(value, { platform = process.platform, run = runFile } = {}) {
  if (
    typeof value !== 'string' ||
    !/^https?:\/\/[^/\s]/i.test(value) ||
    /[\\\x00-\x1f\x7f]/.test(value)
  ) {
    return false;
  }
  const url = URL.parse(value);
  if (!url || !url.hostname || url.username || url.password) return false;

  const options = { timeout: 10_000, windowsHide: true };
  try {
    if (platform === 'darwin') {
      await run('/usr/bin/open', ['-u', url.href], options);
    } else if (platform === 'win32') {
      await run('rundll32.exe', ['url.dll,FileProtocolHandler', url.href], options);
    } else if (platform === 'linux') {
      await run('xdg-open', [url.href], options);
    } else {
      return false;
    }
    return true;
  } catch {
    // execFile errors include the full command, which can contain OAuth state.
    return false;
  }
}
