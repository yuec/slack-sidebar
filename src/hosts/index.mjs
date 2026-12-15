import { antigravityAdapter } from './antigravity.mjs';
import { claudeCodeAdapter, findClaudeDesktopBinary } from './claude-code.mjs';
import { codexAdapter } from './codex.mjs';
import {
  buildHostUiToolMeta,
  buildMergedUiToolMeta,
  dispatchToHostTarget,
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
registerHostAdapter(codexAdapter);

export {
  antigravityAdapter,
  buildHostUiToolMeta,
  buildMergedUiToolMeta,
  claudeCodeAdapter,
  codexAdapter,
  dispatchToHostTarget,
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
