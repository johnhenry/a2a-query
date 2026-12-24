// Linking a surface's flat component list into a tree. Which properties hold
// child ids is the catalog's business: the 1.0 basic catalog is built in, others
// need a `childRefs` function.

import type { A2uiSurface } from "./surfaces.js";
import type { A2uiComponent, A2uiIssue } from "./types.js";
import { isObject } from "./validate.js";

/** The `catalogId` of the A2UI 1.0 basic catalog. */
export const A2UI_BASIC_CATALOG_ID = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";

/** One place in a component that names another component. */
export interface A2uiChildRef {
  /** JSON Pointer to the reference inside the component, e.g. `/children/0` or `/tabs/1/child`. */
  readonly path: string;
  readonly id: string;
  /**
   * Set when the child is a template: it repeats for each item of the
   * data-model list at `path` (relative paths start at the enclosing item).
   */
  readonly template?: { readonly path: string };
}

export interface A2uiChild extends A2uiChildRef {
  /**
   * The child, once. A template is linked but not repeated. Undefined when the
   * component has not arrived yet, or could not be linked (see `issues`).
   */
  readonly node?: A2uiNode;
}

export interface A2uiNode {
  readonly id: string;
  /** The component type, resolved against `catalogId`. */
  readonly type: string;
  /** The component's own catalog, or else the surface's default. */
  readonly catalogId: string;
  /** The component as sent. */
  readonly component: A2uiComponent;
  readonly children: readonly A2uiChild[];
}

export interface A2uiTreeOptions {
  /**
   * The child references of a component from a catalog this module does not
   * know. Return undefined to fall back to the basic catalog's rules.
   */
  childRefs?: (component: A2uiComponent, catalogId: string) => readonly A2uiChildRef[] | undefined;
}

export interface A2uiTree {
  /** Undefined until a component with id `root` has arrived. */
  readonly root?: A2uiNode;
  readonly issues: A2uiIssue[];
}

/** Limits of the A2UI reference implementation. */
const MAX_DEPTH = 50;
const MAX_NODES = 10_000;

const single = (component: A2uiComponent, property: string): A2uiChildRef[] => {
  const id = component[property];
  return typeof id === "string" ? [{ path: `/${property}`, id }] : [];
};

/** A ChildList: component ids, or a template over a data-model list. */
function childList(component: A2uiComponent, property: string): A2uiChildRef[] {
  const value = component[property];
  if (Array.isArray(value)) {
    return value.flatMap((id: unknown, i) => (typeof id === "string" ? [{ path: `/${property}/${i}`, id }] : []));
  }
  if (isObject(value) && typeof value.componentId === "string" && typeof value.path === "string") {
    return [{ path: `/${property}`, id: value.componentId, template: { path: value.path } }];
  }
  return [];
}

function basicChildRefs(component: A2uiComponent): A2uiChildRef[] {
  switch (component.component) {
    case "Row":
    case "Column":
    case "List":
      return childList(component, "children");
    case "Card":
    case "Button":
      return single(component, "child");
    case "Modal":
      return [...single(component, "trigger"), ...single(component, "content")];
    case "Tabs":
      return (Array.isArray(component.tabs) ? component.tabs : []).flatMap((tab: unknown, i) =>
        isObject(tab) && typeof tab.child === "string" ? [{ path: `/tabs/${i}/child`, id: tab.child }] : [],
      );
    default:
      return [];
  }
}

/** Thrown to abandon a tree that expands past MAX_NODES. */
class TooManyNodes extends Error {}

/**
 * The surface's component tree, from the component with id `root`.
 *
 * A missing child is normal while a surface is still arriving, so it is not an
 * issue: its entry has no `node`. A reference that closes a cycle or goes
 * deeper than 50 levels is cut and reported. A tree that expands to more than
 * 10,000 references is reported and gives no `root`.
 */
export function a2uiTree(surface: A2uiSurface, options: A2uiTreeOptions = {}): A2uiTree {
  const issues: A2uiIssue[] = [];
  const reported = new Set<string>();
  const { surfaceId } = surface;
  let count = 0;

  /** Report once per component, however often it is mounted. */
  const report = (code: A2uiIssue["code"], id: string, path: string, message: string): void => {
    const key = JSON.stringify([code, id, path]);
    if (reported.has(key)) return;
    reported.add(key);
    issues.push({ code, path, message, surfaceId, componentId: id });
  };

  const link = (component: A2uiComponent, ancestors: ReadonlySet<string>): A2uiNode | undefined => {
    const { id } = component;
    const catalogId = component["@catalogId"] ?? surface.catalogId;
    if (catalogId === undefined) {
      report("CATALOG_NOT_FOUND", id, "/@catalogId", `component "${id}" names no catalog and the surface has no default`);
      return undefined;
    }
    let refs = options.childRefs?.(component, catalogId);
    if (!refs && catalogId === A2UI_BASIC_CATALOG_ID) refs = basicChildRefs(component);
    if (!refs) {
      report(
        "CATALOG_NOT_FOUND",
        id,
        "",
        `the child references of component "${id}" are unknown: pass childRefs for catalog "${catalogId}"`,
      );
      refs = [];
    }
    const path = new Set(ancestors).add(id);
    const children = refs.map((ref): A2uiChild => {
      if (++count > MAX_NODES) throw new TooManyNodes();
      const child = surface.components.get(ref.id);
      if (!child) return ref;
      if (path.has(ref.id)) {
        report("RECURSION_LIMIT_EXCEEDED", id, ref.path, `circular reference from component "${id}" to "${ref.id}"`);
        return ref;
      }
      if (path.size >= MAX_DEPTH) {
        report("RECURSION_LIMIT_EXCEEDED", id, ref.path, `component "${ref.id}" is nested deeper than ${MAX_DEPTH} levels`);
        return ref;
      }
      const node = link(child, path);
      return node ? { ...ref, node } : ref;
    });
    return { id, type: component.component, catalogId, component, children };
  };

  const rootComponent = surface.components.get("root");
  if (!rootComponent) return { issues };
  try {
    const root = link(rootComponent, new Set());
    return root ? { root, issues } : { issues };
  } catch (err) {
    if (!(err instanceof TooManyNodes)) throw err;
    report("RECURSION_LIMIT_EXCEEDED", "root", "", `the component tree expands to more than ${MAX_NODES} references`);
    return { issues };
  }
}
