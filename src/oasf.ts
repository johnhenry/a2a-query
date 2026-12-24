// AGNTCY directory records → A2A agent cards. The AGNTCY Agent Directory stores
// agents as OASF records (https://schema.oasf.outshift.com); an agent that speaks
// A2A carries its card in the record's `integration/a2a` module. This is the pure
// half of using such a directory as a card source: record in, AgentCard out. No
// directory client, no network, no signature or digest checks.
//
// Where the card sits, per the published OASF schemas:
// - 1.2.0 and later: only in the module's `artifact` descriptor, embedded as
//   base64 (`artifact.data`) or JSON (`artifact.json`), or linked (`artifact.urls`).
//   The module's `data` holds index fields, not the card.
// - 0.7.0 to 1.1.x: in `data.card_data`. An `artifact`, when present, wins.
//   0.7.0 names the module `runtime/a2a`.

import { AgentCard } from "@a2a-js/sdk";
import { DefaultAgentCardResolver } from "@a2a-js/sdk/client";

/** Why a record gave no card. */
export type OasfCardErrorCode =
  /** The value is not an OASF record object. */
  | "invalid-record"
  /** The record has no A2A module: the agent is not described as an A2A agent. */
  | "no-a2a-module"
  /** The A2A module is there but holds no card where its schema version puts it. */
  | "no-card"
  /** The record only links its card; fetch it from `urls`. */
  | "card-not-embedded"
  /** The card is there but cannot be read as an agent card. */
  | "invalid-card";

export class OasfCardError extends Error {
  readonly code: OasfCardErrorCode;
  /** Where the record says the card can be fetched (`card-not-embedded` only). */
  readonly urls: readonly string[];

  constructor(code: OasfCardErrorCode, message: string, urls: readonly string[] = []) {
    super(message);
    this.name = "OasfCardError";
    this.code = code;
    this.urls = urls;
  }
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** `runtime/a2a` is the module's name in OASF 0.7.0. */
const A2A_MODULES = ["integration/a2a", "runtime/a2a"];

/** From 1.2.0 (its prereleases included) the card is only in the module's artifact. */
function cardOnlyInArtifact(schemaVersion: unknown): boolean {
  const m = /^v?(\d+)\.(\d+)/.exec(String(schemaVersion ?? ""));
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > 1 || (major === 1 && minor >= 2);
}

function decodeBase64Json(data: string): unknown {
  try {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new OasfCardError("invalid-card", "the A2A module's artifact.data is not base64-encoded JSON");
  }
}

function rawCard(record: Json, module: Json): unknown {
  if (isObject(module.artifact)) {
    const { data, json, urls } = module.artifact;
    if (typeof data === "string" && data !== "") return decodeBase64Json(data);
    if (json !== undefined && json !== null) return json;
    const links = Array.isArray(urls) ? urls.filter((u): u is string => typeof u === "string") : [];
    if (links.length > 0) {
      throw new OasfCardError(
        "card-not-embedded",
        `the record links its A2A card instead of embedding it: ${links.join(", ")}`,
        links,
      );
    }
    throw new OasfCardError("no-card", "the A2A module's artifact has no data, json or urls");
  }
  if (cardOnlyInArtifact(record.schema_version)) {
    throw new OasfCardError(
      "no-card",
      `the A2A module has no artifact, which OASF ${String(record.schema_version)} requires for the card`,
    );
  }
  const cardData = isObject(module.data) ? module.data.card_data : undefined;
  if (cardData === undefined || cardData === null) {
    throw new OasfCardError("no-card", "the A2A module has no data.card_data");
  }
  return cardData;
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const LEGACY_FIELDS = ["url", "preferredTransport", "additionalInterfaces", "supportsAuthenticatedExtendedCard"];

/** Translates A2A 0.3 cards (common in published records) with the SDK's own translator. */
const legacyCards = new DefaultAgentCardResolver({ legacyCompat: { enabled: true } });

function toAgentCard(raw: unknown): AgentCard {
  if (!isObject(raw) || typeof raw.name !== "string" || raw.name === "") {
    throw new OasfCardError("invalid-card", "the record's A2A card is not an object with a name");
  }
  const interfaces = raw.supportedInterfaces ?? raw.supported_interfaces;
  try {
    if (list(interfaces).length > 0 || !LEGACY_FIELDS.some((f) => f in raw)) return AgentCard.fromJSON(raw);
    // The translator reads these without checking; older records leave some out.
    return legacyCards.normalizeAgentCard({
      ...raw,
      url: typeof raw.url === "string" ? raw.url : "",
      description: raw.description ?? "",
      version: raw.version ?? "",
      protocolVersion: raw.protocolVersion ?? raw.protocol_version,
      capabilities: raw.capabilities ?? {},
      defaultInputModes: list(raw.defaultInputModes),
      defaultOutputModes: list(raw.defaultOutputModes),
      skills: list(raw.skills)
        .filter(isObject)
        .map((s) => ({ ...s, description: s.description ?? "", tags: list(s.tags) })),
    });
  } catch (err) {
    throw new OasfCardError(
      "invalid-card",
      `the record's A2A card cannot be read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * The A2A agent card inside an AGNTCY/OASF directory record (parsed JSON), as
 * the SDK's `AgentCard`. Reads OASF 0.7.0 to 1.2.x; cards written for A2A 0.3
 * come back in the 1.0 shape. Pure and synchronous.
 *
 * Throws an `OasfCardError` when there is no usable card; its `code` says why.
 * For `"card-not-embedded"`, fetch the card from the error's `urls`.
 *
 * Nothing is verified: check the record's signature and `artifact.digest`
 * before trusting a record from a directory you do not control.
 */
export function agentCardFromOasfRecord(record: unknown): AgentCard {
  if (!isObject(record)) throw new OasfCardError("invalid-record", "expected an OASF record object");
  const modules = list(record.modules).filter(isObject);
  for (const name of A2A_MODULES) {
    const module = modules.find((m) => m.name === name);
    if (module) return toAgentCard(rawCard(record, module));
  }
  throw new OasfCardError("no-a2a-module", "the record has no integration/a2a module");
}
