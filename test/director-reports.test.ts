import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseReport, reportInstructions } from "../pi-extension/subagents/director/reports.ts";

const valid = {
  taskId: "t-1",
  summary: "Done",
  paths: ["a.ts"],
  checks: ["npm test: passed"],
  blockers: [] as string[],
};
const fence = (value: unknown) => "```json\n" + JSON.stringify(value, null, 2) + "\n```";
const parse = (value: unknown) => parseReport("t-1", fence(value));

describe("reportInstructions", () => {
  it("names the task and every field", () => {
    const text = reportInstructions('t "1"');
    assert.ok(text.includes(JSON.stringify('t "1"')));
    for (const field of Object.keys(valid)) assert.ok(text.includes(`"${field}"`), field);
  });

  it("shows an example that parses", () => {
    const text = reportInstructions("t-1");
    const example = text.slice(text.indexOf("```json"), text.lastIndexOf("```") + 3);
    assert.equal(parseReport("t-1", example)?.taskId, "t-1");
  });
});

describe("parseReport", () => {
  it("reads the final block after prose and earlier blocks", () => {
    const text = `Notes\n\n\`\`\`json\n{"a":1}\n\`\`\`\n\nReport:\n${fence(valid)}\n\n`;
    assert.deepEqual(parseReport("t-1", text), valid);
    assert.deepEqual(parseReport("t-1", text.replaceAll("\n", "\r\n")), valid);
  });

  it("keeps backticks inside strings and drops unknown fields", () => {
    const report = { ...valid, summary: "used ```json\n``` fences" };
    assert.deepEqual(parse({ ...report, extra: true }), report);
  });

  it("returns undefined without a closing json block", () => {
    for (const text of [
      "",
      "no report",
      JSON.stringify(valid),
      "```",
      "```json",
      fence(valid) + "\ntrailing text",
      fence(valid).replace("```json", "```"),
      fence(valid) + "\n```ts\nx\n```",
      "```json\n{oops\n```",
    ]) {
      assert.equal(parseReport("t-1", text), undefined, text);
    }
  });

  it("rejects wrong shapes and another task", () => {
    for (const value of [null, 1, "x", [], {}]) assert.equal(parse(value), undefined);
    assert.equal(parse({ ...valid, taskId: "t-2" }), undefined);
    assert.equal(parse({ ...valid, summary: "  " }), undefined);
    assert.equal(parse({ ...valid, summary: 1 }), undefined);
    for (const field of ["paths", "checks", "blockers"]) {
      for (const bad of [undefined, "a", [1], [null]]) {
        assert.equal(parse({ ...valid, [field]: bad }), undefined, `${field}: ${bad}`);
      }
    }
  });

  it("accepts fields at their bounds and rejects beyond them", () => {
    assert.ok(parse({ ...valid, summary: "x".repeat(4000) }));
    assert.equal(parse({ ...valid, summary: "x".repeat(4001) }), undefined);
    assert.ok(parse({ ...valid, paths: Array(50).fill("x".repeat(1000)) }));
    assert.equal(parse({ ...valid, checks: Array(51).fill("x") }), undefined);
    assert.equal(parse({ ...valid, blockers: ["x".repeat(1001)] }), undefined);
  });
});
