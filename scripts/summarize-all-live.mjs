import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const outputFlag = args.indexOf('--out');
const outputDir = outputFlag >= 0 ? path.resolve(args[outputFlag + 1] ?? '') : path.resolve('logs/all-live/all-current');
const outputIndices = outputFlag >= 0 ? new Set([outputFlag, outputFlag + 1]) : new Set();
const selections = args.filter((_, index) => !outputIndices.has(index));
if (!selections.length || selections.some(arg => !/^[a-z_]+=\d{4}-\d{2}-\d{2}T[\d.-]+Z$/.test(arg))) {
  throw new Error('Usage: node scripts/summarize-all-live.mjs [--out <directory>] phase=runId ...');
}
if (new Set(selections.map(value => value.split('=')[0])).size !== selections.length) {
  throw new Error('Each phase may be selected only once');
}

/** Preserve every source row and top-level field; nested values stay complete JSON. */
const csvCell = value => {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

const columns = [];
const rows = [];
const rawLines = [];
const runs = [];
let lineStart = 1;
for (const selection of selections) {
  const [phase, runId] = selection.split('=');
  const directory = path.resolve('logs/all-live', runId);
  const jsonlPath = path.join(directory, `${phase}.jsonl`);
  const summaryPath = path.join(directory, `${phase}-summary.json`);
  const sourceLines = fs.readFileSync(jsonlPath, 'utf8').trimEnd().split(/\r?\n/);
  const sourceRows = sourceLines.map((line, index) => {
    try { return JSON.parse(line); }
    catch (error) { throw new Error(`${jsonlPath}:${index + 1}: ${error.message}`); }
  });
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
  if (summary.runId !== runId || summary.phase !== phase) throw new Error(`Run identity mismatch: ${selection}`);
  if (sourceRows.length !== summary.total) throw new Error(`Row count mismatch: ${selection}`);
  for (const row of sourceRows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`Non-object row in ${selection}`);
    for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
    rows.push(row);
    rawLines.push(JSON.stringify(row));
  }
  runs.push({ phase, runId, directory, summary, sourceRows: sourceRows.length,
    jsonl: { startLine: lineStart, endLine: lineStart + sourceRows.length - 1 } });
  lineStart += sourceRows.length;
}

const totals = runs.reduce((sum, run) => ({
  total: sum.total + run.summary.total,
  passed: sum.passed + run.summary.passed,
  failed: sum.failed + run.summary.failed,
  skipped: sum.skipped + run.summary.skipped,
}), { total: 0, passed: 0, failed: 0, skipped: 0 });
const protocolWarnings = runs.flatMap(run => (run.summary.protocolWarnings ?? [])
  .map(warning => ({ phase: run.phase, runId: run.runId, ...warning })));
const coverageMissing = runs.flatMap(run => (run.summary.coverage?.missing ?? [])
  .map(item => ({ phase: run.phase, runId: run.runId, item })));
if (totals.total !== rows.length || totals.failed !== 0 || totals.skipped !== 0 || coverageMissing.length) {
  throw new Error(`Refusing to label a clean aggregate: ${JSON.stringify({ totals, coverageMissing })}`);
}

fs.mkdirSync(outputDir, { recursive: true });
const csv = [columns.join(','), ...rows.map(row => columns.map(column => csvCell(row[column])).join(','))].join('\r\n') + '\r\n';
fs.writeFileSync(path.join(outputDir, 'all-live.csv'), csv);
fs.writeFileSync(path.join(outputDir, 'all-live.jsonl'), rawLines.join('\n') + '\n');
const aggregate = {
  generatedAt: new Date().toISOString(),
  sourceOrder: selections,
  rowOrder: 'Source phase order, then original JSONL line order; no filtering or sorting.',
  csvColumns: columns,
  nestedValues: 'Objects and arrays are complete JSON strings; no truncation.',
  totals,
  protocolWarnings,
  coverageMissing,
  runs: runs.map(run => ({ phase: run.phase, runId: run.runId,
    server: run.summary.server, version: run.summary.version,
    total: run.summary.total, passed: run.summary.passed, failed: run.summary.failed, skipped: run.summary.skipped,
    protocolWarnings: run.summary.protocolWarnings ?? [],
    coverage: run.summary.coverage,
    sourceDirectory: run.directory,
    aggregateJsonlLines: run.jsonl,
  })),
  boundaries: [
    'Minecraft 1.21.1 local offline server; game actions and observations are live.',
    'Agent model is a deterministic injected stub; no real LLM was called.',
    'Three brewing operations verify the 1.21.1 version gate only; 1.21.6 brewing gameplay is unverified.',
    'Vehicle control verifies sustained input, not route displacement; dismount does not verify safe landing.',
    'Two non-fatal PartialReadError warnings occur per connection and remain unresolved.',
  ],
};
fs.writeFileSync(path.join(outputDir, 'all-live-summary.json'), JSON.stringify(aggregate, null, 2) + '\n');
console.log(JSON.stringify({ outputDir, totals, columns, protocolWarnings: protocolWarnings.length, coverageMissing }, null, 2));
