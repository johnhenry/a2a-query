// Finding A2UI messages in A2A artifacts, per the A2UI 1.0 extension for A2A
// (https://a2ui.org/a2a-extension/a2ui/v1.0).

import type { Artifact, Part } from "@a2a-js/sdk";

import type { A2uiIssue, A2uiMessage } from "./types.js";
import { isObject, validateA2uiMessage } from "./validate.js";

/** The media type that marks a data part as A2UI. */
export const A2UI_MIME_TYPE = "application/a2ui+json";

/** The A2A extension URI an agent card lists when the agent speaks A2UI 1.0. */
export const A2UI_EXTENSION_URI = "https://a2ui.org/a2a-extension/a2ui/v1.0";

/**
 * Whether a part is a data part marked as A2UI, by `metadata.mimeType` (what
 * the extension specifies) or by the part's own `mediaType`. The older
 * `application/json+a2ui` marks pre-1.0 payloads and does not count.
 */
export function isA2uiPart(part: Part): boolean {
  if (part.content?.$case !== "data") return false;
  return part.metadata?.mimeType === A2UI_MIME_TYPE || part.mediaType === A2UI_MIME_TYPE;
}

/**
 * The messages in a part's payload. The extension requires an array. The
 * `{ messages: [...] }` wrapper from the 1.0 schemas and a lone message, which
 * the A2UI Python SDK sends, are read as well.
 */
function payloadMessages(data: unknown): unknown[] | undefined {
  if (Array.isArray(data)) return data;
  if (!isObject(data)) return undefined;
  const keys = Object.keys(data);
  if (keys.length === 1 && keys[0] === "messages") return Array.isArray(data.messages) ? data.messages : undefined;
  return [data];
}

export interface A2uiReadResult {
  /** The valid messages, in artifact, part and list order. */
  readonly messages: A2uiMessage[];
  /** What was wrong with the ones left out. */
  readonly issues: A2uiIssue[];
}

/**
 * Collect the A2UI 1.0 messages from artifacts, such as `handle.artifacts()`.
 * Parts that are not A2UI are skipped. An invalid message is reported in
 * `issues` and left out; the ones after it are still read.
 */
export function readA2uiMessages(artifacts: Artifact | readonly Artifact[]): A2uiReadResult {
  const messages: A2uiMessage[] = [];
  const issues: A2uiIssue[] = [];
  for (const artifact of Array.isArray(artifacts) ? (artifacts as readonly Artifact[]) : [artifacts as Artifact]) {
    artifact.parts.forEach((part, partIndex) => {
      if (!isA2uiPart(part)) return;
      const where = { artifactId: artifact.artifactId, partIndex };
      const payload = payloadMessages(part.content!.value);
      if (!payload) {
        issues.push({ code: "VALIDATION_FAILED", path: "", message: "expected an array of A2UI messages", ...where });
        return;
      }
      payload.forEach((message, messageIndex) => {
        const found = validateA2uiMessage(message);
        if (found.length === 0) messages.push(message as A2uiMessage);
        else for (const issue of found) issues.push({ ...issue, ...where, messageIndex });
      });
    });
  }
  return { messages, issues };
}
