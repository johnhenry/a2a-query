// Folding A2UI messages into surfaces: the current component map and data model
// per surface, following the 1.0 protocol's rules for create, update and delete.
// Surfaces are never mutated, so they can sit in a cache or a UI store and be
// compared by reference.

import type {
  A2uiComponent,
  A2uiFunctionResponse,
  A2uiIssue,
  A2uiMessage,
  A2uiMetadata,
  A2uiRendererFunctionCall,
} from "./types.js";
import { isObject } from "./validate.js";

/** A surface after its messages have been applied. */
export interface A2uiSurface {
  readonly surfaceId: string;
  /** Default catalog for components and calls that name none. */
  readonly catalogId?: string;
  readonly sendDataModel: boolean;
  readonly metadata?: A2uiMetadata;
  /** The flat component list by id. `a2uiTree` links it into a tree. */
  readonly components: ReadonlyMap<string, A2uiComponent>;
  /** An object, unless an update replaced the root with another JSON value. */
  readonly dataModel: unknown;
}

export type A2uiSurfaces = ReadonlyMap<string, A2uiSurface>;

export interface A2uiApplyResult {
  /** Active surfaces by id. Surfaces no message touched keep their identity. */
  readonly surfaces: A2uiSurfaces;
  /** `callRendererFunction` bodies, in order. Nothing here runs them. */
  readonly functionCalls: A2uiRendererFunctionCall[];
  /** `agentFunctionResponse` bodies, in order. */
  readonly functionResponses: A2uiFunctionResponse[];
  /** Messages that could not be applied. Each one is skipped as a whole. */
  readonly issues: A2uiIssue[];
}

class ApplyError extends Error {
  readonly code: "INTEGRITY_ERROR" | "DATA_ERROR";
  readonly path: string;

  constructor(code: "INTEGRITY_ERROR" | "DATA_ERROR", path: string, message: string) {
    super(message);
    this.code = code;
    this.path = path;
  }
}

/** Highest list index a path may write, as in the A2UI conformance suite. */
const MAX_LIST_INDEX = 10_000;

const INDEX = /^(?:0|[1-9]\d*)$/;

function pointerTokens(pointer: string): string[] {
  if (/~(?![01])/.test(pointer)) {
    throw new ApplyError("DATA_ERROR", "/path", `"${pointer}" is not a valid JSON Pointer`);
  }
  // Empty segments collapse; "." names the current scope, here the root.
  return pointer
    .split("/")
    .filter((s) => s !== "")
    .filter((s, i, all) => !(s === "." && all.length === 1))
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
}

/** Own-property write that treats `__proto__` as an ordinary key. */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

function listIndex(segment: string, pointer: string): number {
  if (!INDEX.test(segment)) {
    throw new ApplyError("DATA_ERROR", "/path", `cannot set "${pointer}": non-numeric segment "${segment}" on a list`);
  }
  const index = Number(segment);
  if (index > MAX_LIST_INDEX) {
    throw new ApplyError("DATA_ERROR", "/path", `cannot set "${pointer}": list index over ${MAX_LIST_INDEX}`);
  }
  return index;
}

/** `model` with `value` at `pointer`, copying only the containers on the way. */
function writeDataModel(model: unknown, pointer: string, value: unknown): unknown {
  const tokens = pointerTokens(pointer);
  if (tokens.length === 0) return value === null ? {} : value;

  const root = { value: model };
  let holder: Record<string, unknown> | unknown[] = root;
  let slot: string | number = "value";
  for (const segment of tokens) {
    const existing: unknown = Reflect.get(holder, slot);
    let next: Record<string, unknown> | unknown[];
    if (existing === undefined || existing === null) {
      if (value === null) return model; // deleting below something absent
      next = INDEX.test(segment) ? [] : {};
    } else if (Array.isArray(existing)) next = [...(existing as unknown[])];
    else if (isObject(existing)) next = { ...existing };
    else {
      throw new ApplyError("DATA_ERROR", "/path", `cannot set "${pointer}": "${segment}" is below a plain value`);
    }
    if (Array.isArray(holder)) holder[slot as number] = next;
    else define(holder, slot as string, next);

    holder = next;
    if (Array.isArray(next)) {
      slot = listIndex(segment, pointer);
      if (value === null && slot >= next.length) return model;
      while (next.length < slot) next.push(null);
    } else {
      slot = segment;
      if (!Object.hasOwn(next, segment)) {
        if (value === null) return model;
        define(next, segment, undefined); // shadows inherited names such as "constructor"
      }
    }
  }
  if (Array.isArray(holder)) holder[slot as number] = value; // null keeps the other indexes in place
  else if (value === null) Reflect.deleteProperty(holder, slot);
  else define(holder, slot as string, value);
  return root.value;
}

function withComponents(
  current: ReadonlyMap<string, A2uiComponent>,
  components: readonly A2uiComponent[],
): ReadonlyMap<string, A2uiComponent> {
  const seen = new Set<string>();
  const next = new Map(current);
  components.forEach((c, i) => {
    if (seen.has(c.id)) {
      throw new ApplyError("INTEGRITY_ERROR", `/components/${i}/id`, `component id "${c.id}" is used twice in one message`);
    }
    seen.add(c.id);
    next.set(c.id, c); // an update replaces the whole definition
  });
  return next;
}

/**
 * Apply valid messages in order, starting from `surfaces` (default: none).
 * Pass the previous result's `surfaces` to continue, for example when the
 * agent updates a surface it created in an earlier task.
 *
 * A message that breaks a protocol rule (unknown surface, surface created
 * twice, a path that cannot be written) changes nothing and lands in `issues`;
 * the ones after it still apply.
 */
export function applyA2uiMessages(messages: readonly A2uiMessage[], surfaces: A2uiSurfaces = new Map()): A2uiApplyResult {
  const next = new Map(surfaces);
  const functionCalls: A2uiRendererFunctionCall[] = [];
  const functionResponses: A2uiFunctionResponse[] = [];
  const issues: A2uiIssue[] = [];

  const active = (surfaceId: string): A2uiSurface => {
    const surface = next.get(surfaceId);
    if (!surface) throw new ApplyError("INTEGRITY_ERROR", "/surfaceId", `surface "${surfaceId}" does not exist`);
    return surface;
  };

  messages.forEach((message, messageIndex) => {
    let surfaceId: string | undefined;
    try {
      if ("createSurface" in message) {
        const { components, dataModel, catalogId, metadata, sendDataModel } = message.createSurface;
        surfaceId = message.createSurface.surfaceId;
        if (next.has(surfaceId)) {
          throw new ApplyError("INTEGRITY_ERROR", "/surfaceId", `surface "${surfaceId}" already exists`);
        }
        next.set(surfaceId, {
          surfaceId,
          ...(catalogId !== undefined && { catalogId }),
          sendDataModel: sendDataModel ?? false,
          ...(metadata !== undefined && { metadata }),
          components: withComponents(new Map(), components ?? []),
          dataModel: dataModel ?? {},
        });
      } else if ("updateComponents" in message) {
        surfaceId = message.updateComponents.surfaceId;
        const surface = active(surfaceId);
        const components = withComponents(surface.components, message.updateComponents.components);
        next.set(surfaceId, { ...surface, components });
      } else if ("updateDataModel" in message) {
        surfaceId = message.updateDataModel.surfaceId;
        const surface = active(surfaceId);
        const { path = "/", value } = message.updateDataModel;
        const dataModel = writeDataModel(surface.dataModel, path, value);
        if (dataModel !== surface.dataModel) next.set(surfaceId, { ...surface, dataModel });
      } else if ("deleteSurface" in message) {
        next.delete(message.deleteSurface.surfaceId); // unknown ids are a no-op
      } else if ("callRendererFunction" in message) {
        functionCalls.push(message.callRendererFunction);
      } else {
        functionResponses.push(message.agentFunctionResponse);
      }
    } catch (err) {
      if (!(err instanceof ApplyError)) throw err;
      const { code, path } = err;
      issues.push({ code, path, message: err.message, ...(surfaceId !== undefined && { surfaceId }), messageIndex });
    }
  });
  return { surfaces: next, functionCalls, functionResponses, issues };
}
