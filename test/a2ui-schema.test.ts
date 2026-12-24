// validateA2uiMessage is hand-written; here the published A2UI 1.0 schema, run
// through ajv, is the judge. Every sample message, and every single-step
// mutation of it, must get the same verdict from both.

import { readFileSync, readdirSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { validateA2uiMessage } from "../src/a2ui/index.js";

const dir = new URL("./fixtures/a2ui-1.0/", import.meta.url);
const json = (file: string) => JSON.parse(readFileSync(new URL(file, dir), "utf8"));

const ajv = new Ajv2020({ strict: false });
ajv.addSchema(json("common_types.json"));
const schemaAccepts = ajv.compile(json("agent_to_renderer.json"));

const BASIC = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";

/** One message per kind using every envelope field, plus upstream's samples. */
const samples: unknown[] = [
  {
    version: "1.0",
    createSurface: {
      surfaceId: "s",
      catalogId: BASIC,
      sendDataModel: true,
      dataModel: { a: { b: [1, null] } },
      metadata: { extensions: { com_example_x: 1 } },
      components: [
        {
          id: "root",
          component: "Text",
          text: "hi",
          "@catalogId": BASIC,
          "@accessibility": {
            label: { "@path": "/a" },
            description: { "@call": "formatString", catalogId: BASIC, args: { value: "x" } },
            live: "polite",
            hidden: false,
          },
          "@metadata": { extensions: { _y: {} } },
        },
        {
          id: "é_1",
          component: "Text",
          "@accessibility": { label: { "@call": "@index", args: { offset: { "@call": "@index", args: { offset: 1 } } } } },
        },
      ],
    },
  },
  {
    version: "1.0",
    callRendererFunction: {
      surfaceId: "s",
      functionCallId: "c1",
      callFunction: { "@call": "openUrl", catalogId: BASIC, args: { url: "https://example.com" } },
    },
  },
  { version: "1.0", agentFunctionResponse: { functionCallId: "c1", value: null } },
  { version: "1.0", agentFunctionResponse: { functionCallId: "c1", error: { code: "X", message: "y" } } },
  { version: "1.0", updateDataModel: { surfaceId: "s", path: "/a/b", value: 1 } },
  { version: "1.0", deleteSurface: { surfaceId: "s" } },
  ...readFileSync(new URL("contact_form_example.jsonl", dir), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line)),
  ...readdirSync(new URL("examples/", dir)).flatMap((file) => json(`examples/${file}`).messages),
];

const REPLACEMENTS = [
  null, 0, "", "x", "@index", "1x", "Surface", "off", true, [], {}, [null], { "@path": "/p" }, { "@path": 1 },
  { "@call": "f" }, { "@call": "@index" }, { "@call": "@index", args: { offset: "x" } }, { "@call": "@other" },
  { "@call": "f", "@path": "/p" }, { "@call": "f", extra: 1 }, { extensions: { "a-b": 1 } },
  { code: "c", message: "m" }, "0.9",
];

/** Every copy of `value` with one node replaced, one key removed or one key added. */
function* mutations(value: unknown): Generator<unknown> {
  yield* REPLACEMENTS;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      yield value.filter((_, j) => j !== i);
      for (const m of mutations(value[i])) yield value.map((v, j) => (j === i ? m : v));
    }
  } else if (typeof value === "object" && value !== null) {
    for (const key of ["extra", "@extra", "catalogId", "value", "error", "@call", "@path", "deleteSurface"]) {
      if (!(key in value)) yield { ...value, [key]: "x" };
    }
    for (const [key, child] of Object.entries(value)) {
      const { [key]: _, ...rest } = value as Record<string, unknown>;
      yield rest;
      for (const m of mutations(child)) yield { ...value, [key]: m };
    }
  }
}

describe("validateA2uiMessage against the published 1.0 schema", () => {
  it("accepts every sample", () => {
    for (const sample of samples) {
      expect(schemaAccepts(sample), JSON.stringify(schemaAccepts.errors)).toBe(true);
      expect(validateA2uiMessage(sample)).toEqual([]);
    }
  });

  it("agrees with the schema on every one-step mutation", () => {
    const disagreements: unknown[] = [];
    let accepted = 0;
    let rejected = 0;
    for (const sample of samples) {
      for (const mutant of mutations(sample)) {
        const expected = schemaAccepts(mutant);
        if (expected) accepted++;
        else rejected++;
        if ((validateA2uiMessage(mutant).length === 0) !== expected) disagreements.push({ expected, mutant });
      }
    }
    expect(disagreements.slice(0, 5)).toEqual([]);
    // The comparison means something only if both verdicts are well represented.
    expect(accepted).toBeGreaterThan(1000);
    expect(rejected).toBeGreaterThan(1000);
  });
});
