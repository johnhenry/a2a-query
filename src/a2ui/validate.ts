// Validation of A2UI 1.0 agent-to-renderer messages against the published
// envelope schema, hand-written so the package gains no dependency.
// test/a2ui-schema.test.ts checks it against the schema itself through ajv.

import type { A2uiIssue, A2uiMessage } from "./types.js";

type Json = Record<string, unknown>;

export const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** One reference token of a JSON Pointer (RFC 6901). */
const token = (key: string | number): string => String(key).replaceAll("~", "~0").replaceAll("/", "~1");

/** UAX #31, as in the schema's ComponentId and Extensions patterns. */
const IDENTIFIER = /^[\p{XID_Start}_][\p{XID_Continue}]*$/u;

/** `@index` calls can nest without bound in the schema; deeper ones are refused. */
const MAX_CALL_DEPTH = 50;

type Report = (path: string, message: string) => void;

interface Shape {
  required?: readonly string[];
  /** A checker per known property; an unknown property is an error unless `open`. */
  props: Readonly<Record<string, (v: unknown, path: string, report: Report) => void>>;
  open?: boolean;
}

function checkObject(v: unknown, path: string, report: Report, shape: Shape): v is Json {
  if (!isObject(v)) {
    report(path, "expected an object");
    return false;
  }
  for (const key of shape.required ?? []) {
    if (!Object.hasOwn(v, key)) report(`${path}/${token(key)}`, `missing required property "${key}"`);
  }
  for (const [key, value] of Object.entries(v)) {
    if (Object.hasOwn(shape.props, key)) shape.props[key]!(value, `${path}/${token(key)}`, report);
    else if (!shape.open) report(`${path}/${token(key)}`, `unknown property "${key}"`);
  }
  return true;
}

const any = (): void => {};
const string = (v: unknown, path: string, report: Report): void => {
  if (typeof v !== "string") report(path, "expected a string");
};
const boolean = (v: unknown, path: string, report: Report): void => {
  if (typeof v !== "boolean") report(path, "expected a boolean");
};
const object = (v: unknown, path: string, report: Report): void => {
  if (!isObject(v)) report(path, "expected an object");
};
const componentId = (v: unknown, path: string, report: Report): void => {
  if (typeof v !== "string") report(path, "expected a string");
  else if (!IDENTIFIER.test(v)) report(path, `component id "${v}" is not a valid identifier (UAX #31)`);
};

function dynamic(literal: "string" | "number" | "boolean", depth: number) {
  return (v: unknown, path: string, report: Report): void => {
    if (typeof v === literal) return;
    if (isObject(v) && Object.hasOwn(v, "@path")) {
      checkObject(v, path, report, { props: { "@path": string } });
    } else if (isObject(v) && Object.hasOwn(v, "@call")) {
      functionCall(depth + 1)(v, path, report);
    } else {
      report(path, `expected a ${literal}, a data binding or a function call`);
    }
  };
}

function functionCall(depth: number, required: readonly string[] = []) {
  return (v: unknown, path: string, report: Report): void => {
    if (depth > MAX_CALL_DEPTH) return report(path, `function calls nest deeper than ${MAX_CALL_DEPTH}`);
    if (isObject(v) && v["@call"] === "@index") {
      // The one system function: catalogless, with an optional numeric offset.
      checkObject(v, path, report, {
        required,
        props: {
          "@call": any,
          args: (args, p, r) => void checkObject(args, p, r, { props: { offset: dynamic("number", depth) } }),
        },
      });
      return;
    }
    checkObject(v, path, report, {
      required: ["@call", ...required],
      props: {
        "@call": (name, p, r) => {
          if (typeof name !== "string") r(p, "expected a string");
          else if (name === "" || name.startsWith("@")) r(p, `"${name}" is not a catalog function name`);
        },
        catalogId: string,
        args: object,
      },
    });
  };
}

const metadata = (v: unknown, path: string, report: Report): void => {
  checkObject(v, path, report, {
    props: {
      extensions: (ext, p, r) => {
        if (!isObject(ext)) return r(p, "expected an object");
        for (const key of Object.keys(ext)) {
          if (!IDENTIFIER.test(key)) r(`${p}/${token(key)}`, `extension key "${key}" is not a valid identifier (UAX #31)`);
        }
      },
    },
  });
};

const accessibility = (v: unknown, path: string, report: Report): void => {
  checkObject(v, path, report, {
    props: {
      label: dynamic("string", 0),
      description: dynamic("string", 0),
      live: (live, p, r) => {
        if (live !== "off" && live !== "polite" && live !== "assertive") r(p, "expected off, polite or assertive");
      },
      hidden: dynamic("boolean", 0),
    },
  });
};

const component = (v: unknown, path: string, report: Report): void => {
  checkObject(v, path, report, {
    required: ["id", "component"],
    open: true, // the rest is the catalog's
    props: {
      id: componentId,
      component: (type, p, r) => {
        if (typeof type !== "string") r(p, "expected a string");
        else if (type === "Surface") r(p, `"Surface" is reserved and cannot be sent as a component`);
      },
      "@catalogId": string,
      "@accessibility": accessibility,
      "@metadata": metadata,
    },
  });
};

const components = (v: unknown, path: string, report: Report): void => {
  if (!Array.isArray(v)) return report(path, "expected an array of components");
  if (v.length === 0) return report(path, "expected at least one component");
  v.forEach((c, i) => component(c, `${path}/${i}`, report));
};

const functionResponse = (v: unknown, path: string, report: Report): void => {
  const ok = checkObject(v, path, report, {
    required: ["functionCallId"],
    props: {
      functionCallId: string,
      value: any,
      error: (e, p, r) =>
        void checkObject(e, p, r, { required: ["code", "message"], props: { code: string, message: string } }),
    },
  });
  if (ok && Object.hasOwn(v, "value") === Object.hasOwn(v, "error")) {
    report(path, `expected exactly one of "value" and "error"`);
  }
};

const body =
  (shape: Shape) =>
  (v: unknown, path: string, report: Report): void =>
    void checkObject(v, path, report, shape);

const BODIES: Readonly<Record<string, (v: unknown, path: string, report: Report) => void>> = {
  createSurface: body({
    required: ["surfaceId"],
    props: { surfaceId: string, catalogId: string, sendDataModel: boolean, components, dataModel: object, metadata },
  }),
  updateComponents: body({ required: ["surfaceId", "components"], props: { surfaceId: string, components } }),
  updateDataModel: body({ required: ["surfaceId", "value"], props: { surfaceId: string, path: string, value: any } }),
  deleteSurface: body({ required: ["surfaceId"], props: { surfaceId: string } }),
  callRendererFunction: body({
    required: ["functionCallId", "callFunction"],
    props: { surfaceId: string, functionCallId: string, callFunction: functionCall(0, ["catalogId"]) },
  }),
  agentFunctionResponse: functionResponse,
};

const KINDS = Object.keys(BODIES);

/**
 * Check one value against the A2UI 1.0 agent-to-renderer message schema.
 * Returns every problem found; an empty array means the message is valid.
 *
 * The schema leaves component properties and function arguments to the catalog,
 * and so does this: a `Text` without `text` passes here.
 */
export function validateA2uiMessage(value: unknown): A2uiIssue[] {
  if (!isObject(value)) return [{ code: "VALIDATION_FAILED", path: "", message: "expected a message object" }];
  const issues: A2uiIssue[] = [];
  const kinds = KINDS.filter((k) => Object.hasOwn(value, k));
  const first = kinds.length === 1 ? value[kinds[0]!] : undefined;
  const surfaceId = isObject(first) && typeof first.surfaceId === "string" ? first.surfaceId : undefined;
  const report: Report = (path, message) =>
    void issues.push({ code: "VALIDATION_FAILED", path, message, ...(surfaceId !== undefined && { surfaceId }) });

  if (value.version !== "1.0") {
    report(
      "/version",
      value.version === undefined
        ? `missing "version"`
        : `unsupported A2UI version ${JSON.stringify(value.version)}; expected "1.0"`,
    );
  }
  if (kinds.length !== 1) report("", `expected exactly one of ${KINDS.join(", ")}`);
  for (const key of Object.keys(value)) {
    if (key !== "version" && !Object.hasOwn(BODIES, key)) report(`/${token(key)}`, `unknown property "${key}"`);
  }
  if (kinds.length === 1) BODIES[kinds[0]!]!(first, "", report);
  return issues;
}

/** Whether a value is a valid A2UI 1.0 agent-to-renderer message. */
export const isA2uiMessage = (value: unknown): value is A2uiMessage => validateA2uiMessage(value).length === 0;
