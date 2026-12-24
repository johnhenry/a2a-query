// A2UI 1.0 agent-to-renderer message types, transcribed from
// https://a2ui.org/specification/v1_0/agent_to_renderer.json and common_types.json.
// Component properties beyond the envelope belong to a catalog, so they stay
// `unknown` here.

export type A2uiExtensions = Readonly<Record<string, unknown>>;

export interface A2uiMetadata {
  readonly extensions?: A2uiExtensions;
}

export interface A2uiDataBinding {
  readonly "@path": string;
}

export interface A2uiFunctionCall {
  readonly "@call": string;
  readonly catalogId?: string;
  readonly args?: Readonly<Record<string, unknown>>;
}

/** A literal, a data-model binding or a function call. */
export type A2uiDynamic<T> = T | A2uiDataBinding | A2uiFunctionCall;

export interface A2uiAccessibility {
  readonly label?: A2uiDynamic<string>;
  readonly description?: A2uiDynamic<string>;
  readonly live?: "off" | "polite" | "assertive";
  readonly hidden?: A2uiDynamic<boolean>;
}

/** One entry of a surface's flat component list. */
export interface A2uiComponent {
  readonly id: string;
  /** The component type, as named by its catalog. */
  readonly component: string;
  /** Overrides the surface's default catalog. */
  readonly "@catalogId"?: string;
  readonly "@accessibility"?: A2uiAccessibility;
  readonly "@metadata"?: A2uiMetadata;
  /** Catalog-defined properties. Not checked by this module. */
  readonly [property: string]: unknown;
}

export interface A2uiCreateSurface {
  readonly surfaceId: string;
  readonly catalogId?: string;
  readonly sendDataModel?: boolean;
  readonly components?: readonly A2uiComponent[];
  readonly dataModel?: Readonly<Record<string, unknown>>;
  readonly metadata?: A2uiMetadata;
}

export interface A2uiRendererFunctionCall {
  readonly surfaceId?: string;
  readonly functionCallId: string;
  readonly callFunction: A2uiFunctionCall & { readonly catalogId: string };
}

/** Holds exactly one of `value` and `error`. */
export interface A2uiFunctionResponse {
  readonly functionCallId: string;
  readonly value?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

/** One A2UI 1.0 agent-to-renderer message. */
export type A2uiMessage =
  | { readonly version: "1.0"; readonly createSurface: A2uiCreateSurface }
  | {
      readonly version: "1.0";
      readonly updateComponents: { readonly surfaceId: string; readonly components: readonly A2uiComponent[] };
    }
  | {
      readonly version: "1.0";
      readonly updateDataModel: { readonly surfaceId: string; readonly path?: string; readonly value: unknown };
    }
  | { readonly version: "1.0"; readonly deleteSurface: { readonly surfaceId: string } }
  | { readonly version: "1.0"; readonly callRendererFunction: A2uiRendererFunctionCall }
  | { readonly version: "1.0"; readonly agentFunctionResponse: A2uiFunctionResponse };

/**
 * A problem with one message or component. `code`, `path` and `message` follow
 * A2UI's renderer error messages; the location fields are set where known.
 */
export interface A2uiIssue {
  readonly code:
    /** The message does not match the 1.0 schema. */
    | "VALIDATION_FAILED"
    /** An unknown or already active surface, or a component id used twice in one message. */
    | "INTEGRITY_ERROR"
    /** A data-model path that cannot be written. */
    | "DATA_ERROR"
    /** A component whose catalog, or whose child references, cannot be resolved. */
    | "CATALOG_NOT_FOUND"
    /** A component cycle, or a tree over the depth or size limit. */
    | "RECURSION_LIMIT_EXCEEDED";
  /**
   * JSON Pointer to the bad field, inside the message's body for body fields
   * (`/components/0/id`) and at the message itself for `/version`. Empty for
   * the message as a whole.
   */
  readonly path: string;
  readonly message: string;
  readonly surfaceId?: string;
  /** The component a tree issue is about; `path` is then inside that component. */
  readonly componentId?: string;
  /** Index into the messages of the part, or of the list that was applied. */
  readonly messageIndex?: number;
  readonly artifactId?: string;
  /** Index into the artifact's `parts`. */
  readonly partIndex?: number;
}
