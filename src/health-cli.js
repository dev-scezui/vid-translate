// npm run health            read-only checks
// npm run health -- --live  also sends a tiny real translation and transcription
import { runHealthChecks } from "./health.js";

const live = process.argv.includes("--live");
const { ok, checks } = await runHealthChecks({ live });

const width = Math.max(...checks.map((c) => c.name.length));
for (const { name, status, detail, ms } of checks) {
  console.log(`${status.toUpperCase().padEnd(5)} ${name.padEnd(width)}  ${detail} (${ms} ms)`);
}
const count = (status) => checks.filter((c) => c.status === status).length;
console.log(`\n${count("ok")} ok, ${count("warn")} warning(s), ${count("fail")} failed, ${count("off")} off`);
if (!live) console.log("Add -- --live to also send real test requests.");
process.exitCode = ok ? 0 : 1;
