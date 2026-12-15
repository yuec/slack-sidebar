import { antigravityAdapter } from './antigravity.mjs';
import { claudeCodeAdapter, findClaudeDesktopBinary } from './claude-code.mjs';
import { codexAdapter } from './codex.mjs';
import {
  ALL_HOSTS,
  APP_TITLE,
  buildHandshakePrompt,
  deliversInBackgroundWhenBound,
  describeHostOptions,
  getActivePollMode,
  getHostProfile,
  sessionIdFrom,
  threadAdapterOf,
  buildHostUiToolMeta,
  buildMergedUiToolMeta,
  dispatchToHostTarget,
  getHostAdapter,
  getSafeTargetSummary,
  listHostAdapterIds,
  listHostAdapters,
  listTargetOptions,
  normalizeIdentityTarget,
  registerHostAdapter,
  resolveAllHostBinaries,
  resolveDeclaredBinary,
  resolveHostBinaryForId,
  unregisterHostAdapter,
} from './registry.mjs';

registerHostAdapter(antigravityAdapter);
registerHostAdapter(claudeCodeAdapter);
registerHostAdapter(codexAdapter);

export {
  ALL_HOSTS,
  APP_TITLE,
  buildHandshakePrompt,
  deliversInBackgroundWhenBound,
  describeHostOptions,
  getActivePollMode,
  getHostProfile,
  sessionIdFrom,
  threadAdapterOf,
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
  listTargetOptions,
  normalizeIdentityTarget,
  registerHostAdapter,
  resolveAllHostBinaries,
  resolveDeclaredBinary,
  resolveHostBinaryForId,
  unregisterHostAdapter,
};
