// @johnhenry/a2a-query/a2ui — validate and normalize the A2UI 1.0 payloads that
// arrive as A2A artifacts. The data layer only: it renders nothing and runs no
// A2UI function. Framework-free, no dependencies.

export { A2UI_EXTENSION_URI, A2UI_MIME_TYPE, isA2uiPart, readA2uiMessages } from "./artifacts.js";
export type { A2uiReadResult } from "./artifacts.js";
export { isA2uiMessage, validateA2uiMessage } from "./validate.js";
export { applyA2uiMessages } from "./surfaces.js";
export type { A2uiApplyResult, A2uiSurface, A2uiSurfaces } from "./surfaces.js";
export { A2UI_BASIC_CATALOG_ID, a2uiTree } from "./tree.js";
export type { A2uiChild, A2uiChildRef, A2uiNode, A2uiTree, A2uiTreeOptions } from "./tree.js";
export type {
  A2uiAccessibility,
  A2uiComponent,
  A2uiCreateSurface,
  A2uiDataBinding,
  A2uiDynamic,
  A2uiExtensions,
  A2uiFunctionCall,
  A2uiFunctionResponse,
  A2uiIssue,
  A2uiMessage,
  A2uiMetadata,
  A2uiRendererFunctionCall,
} from "./types.js";
