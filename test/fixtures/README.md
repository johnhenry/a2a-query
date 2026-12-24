# Third-party fixtures

Copied from upstream so the tests need no network. Both sources are Apache-2.0
(https://www.apache.org/licenses/LICENSE-2.0).

- `a2ui-1.0/`: the published A2UI 1.0 schemas
  (https://a2ui.org/specification/v1_0/agent_to_renderer.json, `common_types.json`)
  and sample messages from `specification/v1_0/test/cases` and
  `catalogs/basic/v1/examples` of https://github.com/a2ui-project/a2ui at
  `c2e13e5a6018f0a4305a808212bcfe155e8262e0`. Unchanged. Copyright Google LLC.
- `oasf/record-0.7.0.json`, `record-0.8.0.json`, `record-1.0.0.json`: from
  `e2e/fixtures` of https://github.com/agntcy/oasf-sdk at
  `54a032b27ecd932030ca59635c6756de143e6b73`; the authors in the first two were replaced.
  `record-1.1.0.json`: the accountant agent of
  https://github.com/agntcy/coffeeAgntcy at
  `d44a42c986676989707cbf04a2a95cc59a5bebdd`, unchanged. Copyright AGNTCY Contributors.
- `oasf/record-1.2.0.json`: written for these tests and checked against
  https://schema.oasf.outshift.com/schema/1.2.0/objects/record.
