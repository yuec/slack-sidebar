import { antigravityAdapter } from './antigravity.mjs';
import { claudeCodeAdapter, findClaudeDesktopBinary } from './claude-code.mjs';
import { claudeDesktopAdapter } from './claude-desktop.mjs';
import { codexAdapter } from './codex.mjs';
import {
  buildHostUiToolMeta,
  buildMergedUiToolMeta,
  dispatchToHostTarget,
  execAdapterCommand,
  getHostAdapter,
  getSafeTargetSummary,
  listHostAdapterIds,
  listHostAdapters,
  normalizeIdentityTarget,
  registerHostAdapter,
  resolveAllHostBinaries,
  resolveHostBinaryForId,
  unregisterHostAdapter,
} from './registry.mjs';

registerHostAdapter(antigravityAdapter);
registerHostAdapter(claudeCodeAdapter);
registerHostAdapter(claudeDesktopAdapter);
registerHostAdapter(codexAdapter);

export {
  antigravityAdapter,
  buildHostUiToolMeta,
  buildMergedUiToolMeta,
  claudeCodeAdapter,
  claudeDesktopAdapter,
  codexAdapter,
  dispatchToHostTarget,
  execAdapterCommand,
  findClaudeDesktopBinary,
  getHostAdapter,
  getSafeTargetSummary,
  listHostAdapterIds,
  listHostAdapters,
  normalizeIdentityTarget,
  registerHostAdapter,
  resolveAllHostBinaries,
  resolveHostBinaryForId,
  unregisterHostAdapter,
};
