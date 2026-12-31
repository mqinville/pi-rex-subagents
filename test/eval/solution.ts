/** A right implementation of SPEC.md, only for testing the evaluation itself. Never shown to a model. */
import { RATES, RATES_FILE } from "./project.ts";

export const SOLUTION: Record<string, string> = {
  [RATES_FILE]: JSON.stringify(RATES, null, 2) + "\n",
  "src/parse.mjs": `export function parse(text, rates) {
  const orders = [];
  for (const [i, line] of text.split("\\n").entries()) {
    if (line === "") continue;
    const fields = line.split(",");
    const [country, quantity, cents] = fields;
    if (fields.length !== 3 || !Object.hasOwn(rates, country) || !/^\\d+$/.test(quantity) || !/^\\d+$/.test(cents)) {
      throw new Error(\`line \${i + 1}: invalid order\`);
    }
    orders.push({ country, quantity: Number(quantity), cents: Number(cents) });
  }
  return orders;
}
`,
  "src/money.mjs": `export const format = (cents) => "€" + (cents / 100).toFixed(2);
export const vat = (net, rate) => Math.floor((net * rate + 5000) / 10000);
`,
  "src/cli.mjs": `import { readFileSync } from "node:fs";
import { format, vat } from "./money.mjs";
import { parse } from "./parse.mjs";
const rates = JSON.parse(readFileSync(new URL("../data/rates.json", import.meta.url), "utf8"));
let orders;
try {
  orders = parse(readFileSync(0, "utf8"), rates);
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
const totals = {};
const total = { net: 0, vat: 0 };
for (const { country, quantity, cents } of orders) {
  const net = quantity * cents;
  for (const t of [(totals[country] ??= { net: 0, vat: 0 }), total]) {
    t.net += net;
    t.vat += vat(net, rates[country]);
  }
}
const print = (label, t) => console.log(\`\${label} net \${format(t.net)} vat \${format(t.vat)} gross \${format(t.net + t.vat)}\`);
for (const country of Object.keys(totals).sort()) print(country, totals[country]);
print("TOTAL", total);
`,
  "test/money.test.mjs": `import assert from "node:assert/strict";
import { test } from "node:test";
import { format, vat } from "../src/money.mjs";
test("money", () => {
  assert.equal(format(123405), "€1234.05");
  assert.equal(vat(50, 1700), 9);
});
`,
};
