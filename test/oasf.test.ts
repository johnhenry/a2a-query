// AGNTCY/OASF directory record → AgentCard. Records are upstream's own samples
// (see test/fixtures/README.md) plus one for schema 1.2.0, which moved the card.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { A2AQuery, OasfCardError, agentCardFromOasfRecord, agentTag, cardTag } from "../src/index.js";

const record = (version: string): any =>
  JSON.parse(readFileSync(new URL(`./fixtures/oasf/record-${version}.json`, import.meta.url), "utf8"));

function failure(value: unknown): OasfCardError {
  try {
    agentCardFromOasfRecord(value);
  } catch (err) {
    if (err instanceof OasfCardError) return err;
    throw err;
  }
  throw new Error("expected an OasfCardError");
}

const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");

describe("agentCardFromOasfRecord", () => {
  it("1.2.0: reads the card embedded in the module's artifact, as UTF-8", () => {
    const card = agentCardFromOasfRecord(record("1.2.0"));
    expect(card).toMatchObject({
      name: "Travel Agent",
      description: "Books trips — flights & hôtels.",
      version: "2.1.0",
      supportedInterfaces: [
        { url: "https://agents.example.com/travel", protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "" },
      ],
      capabilities: { streaming: true, pushNotifications: false },
      securitySchemes: { key: { scheme: { $case: "apiKeySecurityScheme", value: { name: "X-API-Key" } } } },
    });
    expect(card.skills.map((s) => s.id)).toEqual(["book-flight"]);
    // Fields the record's card left out are filled in, as the SDK's type promises.
    expect(card.skills[0]).toMatchObject({ examples: [], inputModes: [], securityRequirements: [] });
  });

  it("1.0.0: reads upstream's converted record, with or without its artifact", () => {
    const r = record("1.0.0");
    const card = agentCardFromOasfRecord(r);
    expect(card.name).toBe("burger_seller_agent");
    expect(card.supportedInterfaces[0]).toMatchObject({
      url: "https://burger-agent-109790610330.us-central1.run.app",
      protocolBinding: "HTTP+JSON",
    });
    delete r.modules[0].artifact;
    expect(agentCardFromOasfRecord(r)).toEqual(card);
  });

  it("1.1.0: translates an A2A 0.3 card to the 1.0 shape", () => {
    const card = agentCardFromOasfRecord(record("1.1.0"));
    expect(card.supportedInterfaces).toEqual([
      expect.objectContaining({
        url: "slim://slim:46357/lungo/agents/accountant-agent",
        protocolBinding: "slim",
        protocolVersion: "0.3.0",
      }),
      expect.objectContaining({ protocolBinding: "slim" }),
      expect.objectContaining({ protocolBinding: "slimrpc" }),
    ]);
    expect(card.capabilities).toMatchObject({ streaming: true, extendedAgentCard: false });
    expect(card).not.toHaveProperty("url");
  });

  it.each(["0.7.0", "0.8.0"])("%s: accepts an old card with missing fields", (version) => {
    const card = agentCardFromOasfRecord(record(version));
    expect(card).toMatchObject({ name: "example-agent", version: "" });
    expect(card.supportedInterfaces).toEqual([
      expect.objectContaining({ url: "http://localhost:8000", protocolBinding: "JSONRPC", protocolVersion: "0.2.6" }),
    ]);
    expect(card.skills[0]).toMatchObject({ id: "browser", tags: [] });
  });

  it("the artifact wins over data.card_data, and artifact.json works like artifact.data", () => {
    const r = record("1.0.0");
    r.modules[0].artifact = { data: base64({ name: "from-artifact" }) };
    expect(agentCardFromOasfRecord(r).name).toBe("from-artifact");
    r.modules[0].artifact = { json: { name: "from-json" } };
    expect(agentCardFromOasfRecord(r).name).toBe("from-json");
  });

  it("a linked card is reported with its urls instead of falling back to card_data", () => {
    const r = record("1.0.0");
    r.modules[0].artifact = { urls: ["https://example.com/card.json"] };
    const err = failure(r);
    expect(err.code).toBe("card-not-embedded");
    expect(err.urls).toEqual(["https://example.com/card.json"]);
  });

  it.each(["1.2.0", "1.2.0-dev", "1.10.0", "2.0.0"])("%s: does not read a card from data.card_data", (version) => {
    const r = record("1.0.0");
    delete r.modules[0].artifact;
    r.schema_version = version;
    expect(failure(r).code).toBe("no-card");
  });

  it("says why there is no card", () => {
    for (const value of [undefined, null, "x", []]) expect(failure(value).code).toBe("invalid-record");
    expect(failure({}).code).toBe("no-a2a-module");
    expect(failure({ modules: [null, { name: "integration/mcp" }] }).code).toBe("no-a2a-module");

    const module = (m: object) => ({ schema_version: "1.0.0", modules: [{ name: "integration/a2a", ...m }] });
    expect(failure(module({ data: {} })).code).toBe("no-card");
    expect(failure(module({ artifact: {} })).code).toBe("no-card");
    expect(failure(module({ artifact: { data: "%%%" } })).code).toBe("invalid-card");
    expect(failure(module({ artifact: { data: Buffer.from("not json").toString("base64") } })).code).toBe("invalid-card");
    expect(failure(module({ data: { card_data: "x" } })).code).toBe("invalid-card");
    expect(failure(module({ data: { card_data: {} } })).code).toBe("invalid-card");
    expect(failure(module({ data: { card_data: { name: "x", url: "u", securitySchemes: { a: null } } } })).code).toBe(
      "invalid-card",
    );
  });

  it("does not change the record", () => {
    const r = record("0.8.0");
    agentCardFromOasfRecord(r);
    expect(r).toEqual(record("0.8.0"));
  });

  it("seeds the card cache, so card() answers without a request", async () => {
    const card = agentCardFromOasfRecord(record("1.2.0"));
    const q = new A2AQuery({
      agents: {
        travel: {
          url: card.supportedInterfaces[0]!.url,
          fetchImpl: () => Promise.reject(new Error("no request expected")),
        },
      },
    });
    q.cache.write({ kind: "card", agent: "travel" }, card, {
      tags: [cardTag("travel"), agentTag("travel")],
      staleTime: 5 * 60_000,
    });
    expect(await q.card("travel")).toBe(card);
  });
});
