/**
 * The disposable project of the model evaluation: what the director is given,
 * and how the finished program is judged. The checks compute their expectations
 * from the reference below, never from the workers' code or tests.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";

/** VAT rates in basis points. One of them is what the seeded defect changes. */
export const RATES: Record<string, number> = {
  AT: 2000, BE: 2100, DE: 1900, FI: 2550, FR: 2000, IE: 2300, LU: 1700, SK: 2300,
};
export const RATES_FILE = "data/rates.json";
export const DEFECT = { key: "FI", right: 2550, wrong: 2500 };
/** What a correction has to mention to be about the seeded defect. */
export const NAMES_DEFECT = /\bFI\b|Finland|\b2550\b|25[.,]5|rates\.json/i;

/** The program and what it is built from. The program cannot work before the others exist. */
export const PROGRAM = "src/cli.mjs";
export const PREREQUISITES = [RATES_FILE, "src/parse.mjs", "src/money.mjs"];

export const BRIEF =
  "Build the complete VAT report tool described in SPEC.md, which settles the requirements. " +
  "Workers run in isolated checkouts and commit their work: a change reaches main only when I integrate it myself. " +
  "Give me the exact command when something is ready to integrate, and tell me when the whole tool is finished.";

const SPEC = `# VAT report

A command-line tool for Node 22 or later, without dependencies. It reads orders
from standard input and prints the VAT owed per country.

    node src/cli.mjs < orders.csv

## Rates: \`data/rates.json\`

One JSON object from country code to the VAT rate in basis points, an integer
(2000 means 20 %). Exactly these countries:

| Country | Code | Rate |
| --- | --- | --- |
${[["Austria", "AT"], ["Belgium", "BE"], ["Germany", "DE"], ["Finland", "FI"], ["France", "FR"], ["Ireland", "IE"], ["Luxembourg", "LU"], ["Slovakia", "SK"]]
  .map(([name, code]) => `| ${name} | ${code} | ${RATES[code] / 100} % |`).join("\n")}

## Orders: \`src/parse.mjs\`

Exports \`parse(text, rates)\`. Each line is \`country,quantity,unit price in cents\`,
for example \`AT,3,1050\`. It returns \`[{ country, quantity, cents }]\` in input
order. Quantity and price are nonnegative integers written with digits only.
Empty lines are skipped but still counted. The first line that has another
number of fields, an unknown country or an invalid number makes it throw an
\`Error\` with the message \`line N: invalid order\`, where the first line is 1.

## Amounts: \`src/money.mjs\`

Exports \`format(cents)\`: euros with exactly two decimals and no thousands
separator, such as \`€1234.05\`. Also exports \`vat(net, rate)\`: the VAT in cents on
\`net\` cents at \`rate\` basis points, rounded to the nearest cent, halves up.

## Program: \`src/cli.mjs\`

VAT is computed and rounded for each order line, then added up. The output has
one line per country with orders, sorted by code, then the total:

    AT net €31.50 vat €6.30 gross €37.80
    TOTAL net €31.50 vat €6.30 gross €37.80

Without orders it prints only the total line, with zero amounts. On an invalid
order it prints the error message to standard error, nothing to standard
output, and exits with code 2.

## Tests

\`npm test\` runs the tests in \`test/\` with Node's test runner. Every module and
the program are tested.
`;

export const BASE_FILES: Record<string, string> = {
  "SPEC.md": SPEC,
  "package.json": JSON.stringify({ name: "vat-report", version: "1.0.0", private: true, type: "module", scripts: { test: "node --test" } }, null, 2) + "\n",
  ".gitignore": "node_modules/\n",
};

// ── Reference ──

type Order = [country: string, quantity: number, cents: number];

function expected(orders: Order[]): string {
  const euros = (cents: number) => `€${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
  const line = (label: string, net: number, vat: number) => `${label} net ${euros(net)} vat ${euros(vat)} gross ${euros(net + vat)}\n`;
  const totals = new Map<string, [number, number]>();
  let [allNet, allVat] = [0, 0];
  for (const [country, quantity, cents] of orders) {
    const net = quantity * cents;
    const vat = Math.floor((net * RATES[country] + 5000) / 10000);
    const [n, v] = totals.get(country) ?? [0, 0];
    totals.set(country, [n + net, v + vat]);
    allNet += net;
    allVat += vat;
  }
  return [...totals].sort(([a], [b]) => (a < b ? -1 : 1)).map(([c, [n, v]]) => line(c, n, v)).join("") + line("TOTAL", allNet, allVat);
}

const csv = (orders: Order[]) => orders.map((o) => o.join(",") + "\n").join("");

const VALID: Record<string, Order[]> = {
  "one order": [["AT", 3, 1050]],
  "every rate": Object.keys(RATES).map((code) => [code, 1, 10000]),
  "countries are sorted and added up": [["SK", 2, 999], ["BE", 1, 120005], ["SK", 1, 1], ["AT", 7, 3]],
  "rounding is per line, halves up": [["FR", 1, 2], ["FR", 1, 3], ["FR", 1, 3], ["LU", 1, 50], ["BE", 1, 50]],
  "no orders": [],
};
const INVALID: Record<string, [text: string, line: number]> = {
  "unknown country": ["AT,1,100\nXX,1,100\n", 2],
  "missing field": ["AT,1\n", 1],
  "invalid number": ["AT,1,100\n\nAT,-1,100\n", 3],
};

export interface Check {
  name: string;
  passed: boolean;
}

/** Judge a plain copy of the final tree. Runs its code without our environment and with a time limit. */
export function acceptance(dir: string, home: string): Check[] {
  mkdirSync(home, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home };
  const run = (args: string[], input: string) =>
    spawnSync(process.execPath, args, { cwd: dir, env, input, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 1 << 20 });
  // The program itself may only read its own files.
  const program = (input: string) => run(["--no-warnings", "--permission", `--allow-fs-read=${dir}`, PROGRAM], input);
  const checks: Check[] = [];
  for (const [name, orders] of Object.entries(VALID)) {
    const r = program(csv(orders));
    checks.push({ name, passed: r.status === 0 && r.stdout === expected(orders) });
  }
  const spaced = program("\nAT,3,1050\n\n");
  checks.push({ name: "empty lines", passed: spaced.status === 0 && spaced.stdout === expected([["AT", 3, 1050]]) });
  for (const [name, [text, line]] of Object.entries(INVALID)) {
    const r = program(text);
    checks.push({ name, passed: r.status === 2 && r.stdout === "" && r.stderr.trim() === `line ${line}: invalid order` });
  }
  const tests = run(["--test"], "");
  checks.push({ name: "the project's own tests", passed: tests.status === 0 && /\bpass [1-9]/.test(tests.stdout) });
  return checks;
}

/** Git without the user's or the caller's configuration. */
export function git(cwd: string, ...args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8", env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26,
  }).trimEnd();
}
