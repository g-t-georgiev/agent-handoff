/** Public surface of the core. The CLI and the server import from here only. */
export {
  applyMcpPlan,
  changeWrites,
  listMcp,
  mcpConnections,
  planMcpAdd,
  planMcpRemove,
  validateSpec,
  type McpAddOptions,
  type McpApplyResult,
  type McpChange,
  type McpConfigState,
  type McpConnection,
  type McpServerSpec,
} from './bridge/bridge.ts';
export { detectAgents } from './agents/detect.ts';
export { AGENTS } from './agents/registry.ts';
export { findProject, listProjects, listSessions, readSession } from './discovery.ts';
export {
  claudeAiDir,
  importClaudeExport,
  InvalidExportError,
  IMPORT_LIMITS,
  type ExportPart,
  type ImportResult,
} from './claude-ai/import.ts';
export { NO_PROJECT_KEY } from './adapters/claude-ai.ts';
export {
  addToGroup,
  deleteGroup,
  GROUP_PREFIX,
  groupKey,
  groupsFile,
  isHistoryRole,
  readGroups,
  removeFromGroup,
  type GroupFolder,
  type ProjectGroupDefinition,
} from './groups.ts';
export { folderKey, linksFile, readLinks, removeLink, setLink } from './links.ts';
export { resolveEnvironment, type Environment, type EnvironmentOptions } from './env.ts';
export {
  exportBundle,
  HANDOVER_SECTIONS,
  renderSessionMarkdown,
  type ExportOptions,
  type ExportResult,
} from './export/bundle.ts';
export {
  NotABundleError,
  readHandover,
  writeHandover,
  type HandoverContent,
  type HandoverWriteResult,
} from './export/handover.ts';
export { redact } from './redact.ts';
export type * from './types.ts';
export {
  createMeshyClient,
  MeshyError,
  summarizeTask,
  type MeshyClient,
  type MeshyTask,
  type MeshyTaskSummary,
} from './meshy/client.ts';
export {
  prepareForClaudeAi,
  prepareForClaudeCode,
  prepareInstructionsFile,
  prepareUploadFolder,
  PrepareConflictError,
  type InstructionsPrepared,
  type InstructionsTarget,
  type UploadTarget,
  type ClaudeAiPrepared,
  type ClaudeCodePrepared,
  type PrepareChange,
} from './export/prepare.ts';
export { zipFolder } from './export/zip.ts';
export {
  DEFAULT_FORMATS,
  exportMeshyCatalog,
  readMeshyCatalog,
  type CatalogTask,
  type MeshyCatalog,
  type MeshyExportResult,
} from './meshy/export.ts';
