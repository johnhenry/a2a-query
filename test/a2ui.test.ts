// @johnhenry/a2a-query/a2ui: finding, validating and folding A2UI 1.0 payloads.
// The data-model and integrity cases follow A2UI's own conformance suite
// (conformance/core in a2ui-project/a2ui).

import { readFileSync } from "node:fs";
import { TaskState, type Artifact, type Part } from "@a2a-js/sdk";
import { AgentEvent } from "@a2a-js/sdk/server";
import { describe, expect, it } from "vitest";
import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_MIME_TYPE,
  a2uiTree,
  applyA2uiMessages,
  isA2uiMessage,
  isA2uiPart,
  readA2uiMessages,
  validateA2uiMessage,
  type A2uiComponent,
  type A2uiMessage,
  type A2uiNode,
  type A2uiSurface,
} from "../src/a2ui/index.js";
import type { AgentExecutor } from "../src/testing/mockAgent.js";
import type { TaskHandle } from "../src/index.js";
import { msg, setup } from "./helpers.js";

const example = (name: string): A2uiMessage[] =>
  JSON.parse(readFileSync(new URL(`./fixtures/a2ui-1.0/examples/${name}.json`, import.meta.url), "utf8")).messages;

const dataPart = (value: unknown, over: Partial<Part> = {}): Part => ({
  content: { $case: "data", value },
  metadata: { mimeType: A2UI_MIME_TYPE },
  filename: "",
  mediaType: "",
  ...over,
});

const artifact = (artifactId: string, ...parts: Part[]): Artifact => ({
  artifactId,
  name: "",
  description: "",
  parts,
  metadata: undefined,
  extensions: [],
});

const create = (over: object = {}): A2uiMessage => ({
  version: "1.0",
  createSurface: { surfaceId: "s", catalogId: A2UI_BASIC_CATALOG_ID, ...over },
});
const setData = (path: string | undefined, value: unknown): A2uiMessage => ({
  version: "1.0",
  updateDataModel: { surfaceId: "s", ...(path !== undefined && { path }), value },
});
const setComponents = (...components: A2uiComponent[]): A2uiMessage => ({
  version: "1.0",
  updateComponents: { surfaceId: "s", components },
});
const text = (id: string, value = id): A2uiComponent => ({ id, component: "Text", text: value });

describe("validateA2uiMessage", () => {
  it("points at each problem, relative to the message body", () => {
    const issues = validateA2uiMessage({
      version: "1.0",
      updateComponents: {
        surfaceId: "s",
        components: [text("ok"), { id: "1st", component: "Surface", "@metadata": { extensions: { "a/b": 1 } } }],
      },
    });
    expect(issues.map((i) => [i.code, i.surfaceId, i.path])).toEqual([
      ["VALIDATION_FAILED", "s", "/components/1/id"],
      ["VALIDATION_FAILED", "s", "/components/1/component"],
      ["VALIDATION_FAILED", "s", "/components/1/@metadata/extensions/a~1b"],
    ]);
  });

  it("accepts 1.0 only", () => {
    const message = { deleteSurface: { surfaceId: "s" } };
    expect(isA2uiMessage({ version: "1.0", ...message })).toBe(true);
    for (const version of [undefined, "0.9", "v0.9", "v1.0", 1]) {
      expect(validateA2uiMessage({ ...message, version }).map((i) => i.path)).toEqual(["/version"]);
    }
  });

  it("refuses absurdly nested calls instead of overflowing the stack", () => {
    let offset: unknown = 0;
    for (let i = 0; i < 100_000; i++) offset = { "@call": "@index", args: { offset } };
    const [issue, ...rest] = validateA2uiMessage(setComponents({ ...text("root"), "@accessibility": { label: offset } } as never));
    expect(issue?.message).toMatch(/nest deeper than 50/);
    expect(rest).toEqual([]);
  });
});

describe("readA2uiMessages", () => {
  it("recognizes A2UI parts by metadata.mimeType or mediaType", () => {
    expect(isA2uiPart(dataPart([]))).toBe(true);
    expect(isA2uiPart(dataPart([], { metadata: undefined, mediaType: A2UI_MIME_TYPE }))).toBe(true);
    expect(isA2uiPart(dataPart([], { metadata: undefined }))).toBe(false);
    expect(isA2uiPart(dataPart([], { metadata: { mimeType: "application/json+a2ui" } }))).toBe(false);
    expect(isA2uiPart(dataPart([], { content: { $case: "text", value: "[]" } }))).toBe(false);
  });

  it("reads a list, a wrapped list and a lone message, in order", () => {
    const [a, b, c, d] = [create(), setData("/x", 1), setData("/x", 2), setData("/x", 3)];
    const { messages, issues } = readA2uiMessages([
      artifact("one", dataPart([a, b]), dataPart({ ignored: true }, { metadata: undefined }), dataPart({ messages: [c] })),
      artifact("two", dataPart(d)),
    ]);
    expect(messages).toEqual([a, b, c, d]);
    expect(issues).toEqual([]);
  });

  it("leaves out a bad message, says where it was, and keeps going", () => {
    const { messages, issues } = readA2uiMessages(
      artifact("one", dataPart("nope"), dataPart([create(), { version: "1.0", createSurface: {} }, setData("/x", 1)])),
    );
    expect(messages).toHaveLength(2);
    expect(issues).toEqual([
      expect.objectContaining({ artifactId: "one", partIndex: 0, path: "" }),
      expect.objectContaining({ artifactId: "one", partIndex: 1, messageIndex: 1, path: "/surfaceId" }),
    ]);
  });
});

describe("applyA2uiMessages", () => {
  const model = (dataModel: object, ...messages: A2uiMessage[]) => {
    const result = applyA2uiMessages([create({ dataModel }), ...messages]);
    return { dataModel: result.surfaces.get("s")!.dataModel, issues: result.issues };
  };

  it("creates, updates and deletes surfaces", () => {
    const { surfaces, issues } = applyA2uiMessages([
      create({ components: [text("root", "old"), text("kept")] }),
      setComponents({ id: "root", component: "Column", children: ["kept"] }),
      { version: "1.0", createSurface: { surfaceId: "gone" } },
      { version: "1.0", deleteSurface: { surfaceId: "gone" } },
      { version: "1.0", deleteSurface: { surfaceId: "never" } },
    ]);
    expect(issues).toEqual([]);
    expect([...surfaces.keys()]).toEqual(["s"]);
    expect(surfaces.get("s")).toMatchObject({ sendDataModel: false, dataModel: {} });
    // An update replaces the whole definition: no "text" left over.
    expect(surfaces.get("s")!.components.get("root")).toEqual({ id: "root", component: "Column", children: ["kept"] });
    expect(surfaces.get("s")!.components.has("kept")).toBe(true);
  });

  it("skips a message that breaks the rules as a whole, and applies the rest", () => {
    const { surfaces, issues } = applyA2uiMessages([
      setData("/x", 1),
      create({ components: [text("root", "first")] }),
      create(),
      setComponents(text("root", "a"), text("root", "b")),
      setData("/x", 2),
    ]);
    expect(issues.map((i) => [i.messageIndex, i.code, i.path, i.surfaceId])).toEqual([
      [0, "INTEGRITY_ERROR", "/surfaceId", "s"],
      [2, "INTEGRITY_ERROR", "/surfaceId", "s"],
      [3, "INTEGRITY_ERROR", "/components/1/id", "s"],
    ]);
    expect(surfaces.get("s")!.components.get("root")).toMatchObject({ text: "first" });
    expect(surfaces.get("s")!.dataModel).toEqual({ x: 2 });
  });

  it("continues from earlier surfaces without changing them", () => {
    const first = applyA2uiMessages([create({ dataModel: { a: { n: 1 }, b: { n: 1 } } }), { version: "1.0", createSurface: { surfaceId: "other" } }]);
    const before = structuredClone(first.surfaces);
    const second = applyA2uiMessages([setData("/a/n", 2), setComponents(text("root"))], first.surfaces);
    expect(first.surfaces).toEqual(before);
    expect(second.surfaces.get("s")!.dataModel).toEqual({ a: { n: 2 }, b: { n: 1 } });
    expect(second.surfaces.get("other")).toBe(first.surfaces.get("other"));
    const b = (s: A2uiSurface | undefined) => (s!.dataModel as { b: unknown }).b;
    expect(b(second.surfaces.get("s"))).toBe(b(first.surfaces.get("s")));
  });

  it("hands function calls and responses back in order", () => {
    const call = { functionCallId: "1", callFunction: { "@call": "openUrl", catalogId: "c" } };
    const response = { functionCallId: "2", value: null };
    const result = applyA2uiMessages([
      { version: "1.0", callRendererFunction: call },
      { version: "1.0", agentFunctionResponse: response },
    ]);
    expect(result.functionCalls).toEqual([call]);
    expect(result.functionResponses).toEqual([response]);
  });

  it.each<[string, object, string | undefined, unknown, unknown]>([
    ["sets a value", { a: 1 }, "/b", 2, { a: 1, b: 2 }],
    ["replaces the root without a path", { a: 1 }, undefined, { b: 2 }, { b: 2 }],
    ["replaces the root at /", { a: 1 }, "/", [1], [1]],
    ["null at the root empties the model", { a: 1 }, "/", null, {}],
    ["null deletes a key", { a: { b: 1, c: 2 } }, "/a/b", null, { a: { c: 2 } }],
    ["null below something absent does nothing", { a: 1 }, "/x/y", null, { a: 1 }],
    ["null in a list keeps the other indexes", { a: ["x", "y", "z"] }, "/a/1", null, { a: ["x", null, "z"] }],
    ["creates objects on the way", {}, "/a/b/c", 1, { a: { b: { c: 1 } } }],
    ["creates and pads lists on the way", {}, "/a/2/n", 1, { a: [null, null, { n: 1 }] }],
    ["writes a list item", { a: ["x", "y"] }, "/a/1", "Y", { a: ["x", "Y"] }],
    ["collapses extra slashes", {}, "//a///b//", 1, { a: { b: 1 } }],
    ["unescapes tokens", { "m~0": 0, "m/1": 0, "m~1": 0 }, "/m~01", 1, { "m~0": 0, "m/1": 0, "m~1": 1 }],
    ["unescapes slashes", { "a/b": { "c~d": 0 } }, "/a~1b/c~0d", 1, { "a/b": { "c~d": 1 } }],
  ])("data model: %s", (_name, before, path, value, after) => {
    const result = model(before, setData(path, value));
    expect(result.issues).toEqual([]);
    expect(result.dataModel).toEqual(after);
  });

  it.each([
    ["/items/01", "non-numeric segment"],
    ["/items/key", "non-numeric segment"],
    ["/items/10001", "list index over"],
    ["/new/10001/x", "list index over"],
    ["/user/name/first", "plain value"],
    ["/a~2", "not a valid JSON Pointer"],
  ])("data model: refuses %s", (path, reason) => {
    const before = { items: ["a"], user: { name: "Al" } };
    const result = model(before, setData(path, 1));
    expect(result.dataModel).toEqual(before);
    expect(result.issues).toEqual([
      expect.objectContaining({ code: "DATA_ERROR", path: "/path", message: expect.stringContaining(reason) }),
    ]);
  });

  it("data model: names such as __proto__ are ordinary keys", () => {
    const result = model({}, setData("/__proto__/polluted", true), setData("/constructor/x", 1));
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(Object.keys(result.dataModel as object)).toEqual(["__proto__", "constructor"]);
    expect(Object.getPrototypeOf(result.dataModel)).toBe(Object.prototype);
  });
});

describe("a2uiTree", () => {
  const surface = (...messages: A2uiMessage[]) => applyA2uiMessages(messages).surfaces.values().next().value!;
  const outline = (node: A2uiNode | undefined): unknown =>
    node && { [node.id]: node.children.map((c) => (c.node ? outline(c.node) : c.id)) };

  it("links every child slot of the basic catalog", () => {
    const { root, issues } = a2uiTree(surface(...example("modal")));
    expect(issues).toEqual([]);
    expect(outline(root)).toEqual({
      root: [{ title: [] }, { modal_comp: [{ open_btn: [{ open_btn_text: [] }] }, { modal_content: [{ modal_text: [] }] }] }],
    });
    expect(root!.children[1]!.node).toMatchObject({ type: "Modal", catalogId: A2UI_BASIC_CATALOG_ID });
    expect(root!.children[1]!.node!.children.map((c) => c.path)).toEqual(["/trigger", "/content"]);

    const tabs = surface(create({ components: [{ id: "root", component: "Tabs", tabs: [{ child: "a" }, { child: "b" }] }, text("b")] }));
    expect(a2uiTree(tabs).root!.children).toEqual([
      { path: "/tabs/0/child", id: "a" },
      { path: "/tabs/1/child", id: "b", node: expect.objectContaining({ id: "b" }) },
    ]);
  });

  it("links a template once and keeps its data path", () => {
    const { root } = a2uiTree(surface(...example("child-list-template")));
    const items = root!.children[0]!.node!.children[1]!.node!;
    expect(items.children).toEqual([
      expect.objectContaining({ path: "/children", id: "item_row", template: { path: "/items" } }),
    ]);
    expect(outline(items)).toEqual({ item_list: [{ item_row: [{ item_name: [] }, { qty_label: [] }, { item_qty: [] }] }] });
  });

  it("has no root until one arrives, and leaves absent children open", () => {
    expect(a2uiTree(surface(create()))).toEqual({ issues: [] });
    const partial = surface(create({ components: [{ id: "root", component: "Card", child: "later" }] }));
    expect(a2uiTree(partial)).toMatchObject({ issues: [], root: { children: [{ path: "/child", id: "later" }] } });
  });

  it("cuts cycles and over-deep nesting", () => {
    const cyclic = surface(
      create({ components: [{ id: "root", component: "Column", children: ["a", "t"] }, { id: "a", component: "Card", child: "root" }, text("t")] }),
    );
    const cut = a2uiTree(cyclic);
    expect(outline(cut.root)).toEqual({ root: [{ a: ["root"] }, { t: [] }] });
    expect(cut.issues).toEqual([
      expect.objectContaining({ code: "RECURSION_LIMIT_EXCEEDED", componentId: "a", path: "/child", surfaceId: "s" }),
    ]);

    const chain = Array.from({ length: 60 }, (_, i) => ({ id: i ? `c${i}` : "root", component: "Card", child: `c${i + 1}` }));
    let { root: node, issues } = a2uiTree(surface(create({ components: chain })));
    let depth = 0;
    for (; node; node = node.children[0]?.node) depth++;
    expect(depth).toBe(50);
    expect(issues.map((i) => i.code)).toEqual(["RECURSION_LIMIT_EXCEEDED"]);
  });

  it("gives up on a small payload that expands into a huge tree", () => {
    const levels = Array.from({ length: 12 }, (_, i) => ({
      id: i ? `l${i}` : "root",
      component: "Column",
      children: Array(4).fill(i === 11 ? "leaf" : `l${i + 1}`),
    }));
    const { root, issues } = a2uiTree(surface(create({ components: [...levels, text("leaf")] })));
    expect(root).toBeUndefined();
    expect(issues).toEqual([expect.objectContaining({ code: "RECURSION_LIMIT_EXCEEDED", message: expect.stringContaining("10000") })]);
  });

  it("needs childRefs for other catalogs, and a catalog for every component", () => {
    const custom = surface(
      create({
        catalogId: "example.com:kit",
        components: [
          { id: "root", component: "Split", left: "a", right: "b" },
          text("a"),
          { id: "b", component: "Card", "@catalogId": A2UI_BASIC_CATALOG_ID, child: "a" },
        ],
      }),
    );
    expect(a2uiTree(custom).issues).toEqual([
      expect.objectContaining({ code: "CATALOG_NOT_FOUND", componentId: "root", message: expect.stringContaining("example.com:kit") }),
    ]);
    const { root, issues } = a2uiTree(custom, {
      childRefs: (c, catalogId) =>
        catalogId !== "example.com:kit"
          ? undefined
          : ["left", "right"].flatMap((p) => (typeof c[p] === "string" ? [{ path: `/${p}`, id: c[p] as string }] : [])),
    });
    expect(issues).toEqual([]);
    expect(outline(root)).toEqual({ root: [{ a: [] }, { b: [{ a: [] }] }] });

    const none = applyA2uiMessages([{ version: "1.0", createSurface: { surfaceId: "s", components: [text("root")] } }]);
    expect(a2uiTree(none.surfaces.get("s")!)).toEqual({
      issues: [expect.objectContaining({ code: "CATALOG_NOT_FOUND", componentId: "root" })],
    });
  });
});

describe("over A2A", () => {
  it("reads the surfaces of a finished task from its cached artifacts", async () => {
    const executor: AgentExecutor = {
      execute: async (ctx, bus) => {
        const parts = example("child-list-template").map((m) => dataPart([m]));
        bus.publish(
          AgentEvent.task({
            id: ctx.taskId,
            contextId: ctx.contextId,
            status: { state: TaskState.TASK_STATE_COMPLETED, message: undefined, timestamp: undefined },
            artifacts: [artifact("ui", ...parts)],
            history: [],
            metadata: undefined,
          }),
        );
        bus.finished();
      },
      cancelTask: async () => {},
    };
    const { q } = setup(executor);
    const handle = (await q.sendMessage("a1", msg("show the list"))) as TaskHandle;
    await handle.result();

    const read = readA2uiMessages(handle.artifacts());
    const { surfaces, issues } = applyA2uiMessages(read.messages);
    expect([...read.issues, ...issues]).toEqual([]);
    const surface = surfaces.get("gallery-child-list-template")!;
    expect(surface.dataModel).toMatchObject({ items: [{ name: "Apple" }, { name: "Banana" }, { name: "Cherry" }] });
    expect(a2uiTree(surface).root?.id).toBe("root");
  });
});
