/**
 * make-report.ts — builds out/report.html comparing agent-prompt variants.
 *
 * Usage: npx tsx make-report.ts
 *
 * Reads:  out/meta.json, out/results/<variant>/<slug>.json + .png,
 *         out/start/<slug>.png, out/gt/<slug>.png
 * Writes: out/report.html (self-contained; images by relative path)
 */
import * as fs from "node:fs";
import * as path from "node:path";

const OUT = path.join(__dirname, "out");
// The four canonical (Sonnet) variants: always shown as columns, even if empty.
const CANONICAL_VARIANTS = ["baseline", "priors", "example", "example-images"] as const;
const EXEMPLAR_SLUG = "mary-keitany"; // held-out worked example, excluded from runs
const EPS = 0.0005; // dead-band for improved / unchanged / vandalized

type Variant = string; // canonical name, or "<variant>@<model-short>" for phase-2 runs

/** Split a column name into its variant prefix and optional @model-short suffix. */
function splitColumn(col: Variant): { prefix: string; modelShort: string | null } {
  const at = col.indexOf("@");
  if (at === -1) return { prefix: col, modelShort: null };
  return { prefix: col.slice(0, at), modelShort: col.slice(at + 1) };
}

/**
 * Columns = the four canonical variants (always, in canonical order) plus any
 * other directory under out/results/ containing at least one .json — sorted by
 * variant prefix in canonical order, then alphabetically. Dot/junk dirs skipped.
 */
function discoverColumns(): Variant[] {
  const resultsDir = path.join(OUT, "results");
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(resultsDir, { withFileTypes: true });
  } catch {
    // no results dir yet — canonical columns still render (all pending)
  }
  const canonicalSet = new Set<string>(CANONICAL_VARIANTS);
  const extras: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith(".")) continue;
    if (canonicalSet.has(e.name)) continue;
    const hasJson = fs.readdirSync(path.join(resultsDir, e.name)).some((f) => f.endsWith(".json"));
    if (hasJson) extras.push(e.name);
  }
  const canonIndex = (name: string) => {
    const i = (CANONICAL_VARIANTS as readonly string[]).indexOf(splitColumn(name).prefix);
    return i === -1 ? CANONICAL_VARIANTS.length : i;
  };
  extras.sort((a, b) => canonIndex(a) - canonIndex(b) || a.localeCompare(b));
  return [...CANONICAL_VARIANTS, ...extras];
}

interface MetaEntry {
  slug: string;
  name: string;
  w: number;
  h: number;
  threshold: number;
  startVsGtIoU: number;
}

interface ToolCall {
  round: number;
  name: string;
  args: unknown;
  result: unknown;
}

interface RunResult {
  variant: string;
  slug: string;
  name: string;
  model: string;
  rounds: number;
  cost: number; // dollars
  finished: boolean;
  finishReason?: string;
  iou: number;
  iouStart: number;
  toolCalls: ToolCall[];
  log: string[];
  durationMs?: number;
}

// ---------- loading ----------

function loadMeta(): MetaEntry[] {
  const p = path.join(OUT, "meta.json");
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    console.error(`Cannot read ${p}: ${(e as Error).message}`);
    process.exit(1);
  }
}

function loadResult(variant: Variant, slug: string): RunResult | null {
  const p = path.join(OUT, "results", variant, `${slug}.json`);
  if (!fs.existsSync(p)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    console.warn(`WARN: skipping malformed JSON ${p}: ${(e as Error).message}`);
    return null;
  }
  const r = parsed as Partial<RunResult>;
  if (typeof r !== "object" || r === null || typeof r.iou !== "number" || typeof r.iouStart !== "number") {
    console.warn(`WARN: skipping ${p}: missing required numeric fields iou/iouStart`);
    return null;
  }
  return {
    variant: String(r.variant ?? variant),
    slug: String(r.slug ?? slug),
    name: String(r.name ?? slug),
    model: String(r.model ?? "?"),
    rounds: typeof r.rounds === "number" ? r.rounds : 0,
    cost: typeof r.cost === "number" ? r.cost : 0,
    finished: Boolean(r.finished),
    finishReason: r.finishReason != null ? String(r.finishReason) : undefined,
    iou: r.iou,
    iouStart: r.iouStart,
    toolCalls: Array.isArray(r.toolCalls) ? (r.toolCalls as ToolCall[]) : [],
    log: Array.isArray(r.log) ? r.log.map(String) : [],
    durationMs: typeof r.durationMs === "number" ? r.durationMs : undefined,
  };
}

// ---------- formatting ----------

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const fIou = (x: number) => x.toFixed(4);
const fCents = (dollars: number) => (dollars * 100).toFixed(2);
const fDelta = (d: number) => {
  const abs = Math.abs(d).toFixed(4);
  const sign = abs === "0.0000" ? "±" : d > 0 ? "+" : "−";
  return `${sign}${abs}`;
};

function compactJson(v: unknown, max = 80): string {
  let s: string;
  try {
    s = typeof v === "string" ? v : JSON.stringify(v);
  } catch {
    s = String(v);
  }
  if (s == null) s = "";
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

// ---------- summary stats ----------

interface VariantStats {
  variant: Variant;
  n: number;
  meanIou: number | null;
  meanDelta: number | null;
  finished: number;
  vandalism: number;
  meanRounds: number | null;
  meanCostCents: number | null;
  totalCostDollars: number;
}

function summarize(variant: Variant, results: RunResult[]): VariantStats {
  const n = results.length;
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  return {
    variant,
    n,
    meanIou: mean(results.map((r) => r.iou)),
    meanDelta: mean(results.map((r) => r.iou - r.iouStart)),
    finished: results.filter((r) => r.finished).length,
    vandalism: results.filter((r) => r.iou < r.iouStart - EPS).length,
    meanRounds: mean(results.map((r) => r.rounds)),
    meanCostCents: n ? (results.reduce((a, r) => a + r.cost, 0) / n) * 100 : null,
    totalCostDollars: results.reduce((a, r) => a + r.cost, 0),
  };
}

// ---------- HTML pieces ----------

const CSS = `
  :root {
    --bg: #f6f5f2; --card: #ffffff; --ink: #1f2328; --muted: #6b7280;
    --line: #e2e0da; --good: #157347; --bad: #b3261e; --flat: #6b7280;
    --accent: #b45309;
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 28px 32px 60px; background: var(--bg); color: var(--ink);
         font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  h2 { font-size: 16px; margin: 28px 0 10px; }
  .sub { color: var(--muted); margin: 0 0 20px; }
  table.summary { border-collapse: collapse; background: var(--card); border: 1px solid var(--line); }
  table.summary th, table.summary td { padding: 7px 14px; border-bottom: 1px solid var(--line);
    text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  table.summary th { background: #fbfaf8; font-weight: 600; font-size: 12.5px; color: var(--muted);
    text-transform: uppercase; letter-spacing: 0.03em; }
  table.summary td:first-child, table.summary th:first-child { text-align: left; }
  table.summary td.best { font-weight: 700; color: var(--accent); }
  table.grid { border-collapse: collapse; width: 100%; }
  table.grid th { position: sticky; top: 0; background: var(--bg); z-index: 2;
    padding: 8px 6px; text-align: left; font-size: 13px; border-bottom: 2px solid var(--line); }
  th.canonical-col { background: #f0ede4; }
  th.phase2-col { background: #e8edf2; }
  .small { font-size: 11px; font-weight: 400; color: var(--muted); }
  table.grid td { vertical-align: top; padding: 10px 6px; border-bottom: 1px solid var(--line); }
  .cell { width: 268px; }
  .cell img { width: 260px; height: auto; display: block; border: 1px solid var(--line);
    border-radius: 3px; background: #fff; }
  .rowname { font-weight: 600; white-space: nowrap; padding-right: 10px; }
  .rowname .slug { display: block; font-weight: 400; color: var(--muted); font-size: 12px; }
  .exemplar-tag { display: inline-block; margin-top: 4px; padding: 1px 7px; border-radius: 9px;
    background: #ede9dd; color: #7a6a3a; font-size: 11.5px; }
  .stats { margin-top: 5px; font-size: 12.5px; line-height: 1.5; font-variant-numeric: tabular-nums; }
  .iou { font-weight: 700; }
  .iou.good { color: var(--good); } .iou.bad { color: var(--bad); } .iou.flat { color: var(--flat); }
  .meta-line { color: var(--muted); }
  .pending { width: 260px; height: 160px; display: flex; align-items: center; justify-content: center;
    border: 1px dashed var(--line); border-radius: 3px; color: var(--muted); background: #fbfaf8;
    font-size: 13px; }
  details.transcript { margin-top: 6px; font-size: 11px; }
  details.transcript summary { cursor: pointer; color: var(--muted); font-size: 12px; }
  details.transcript pre { margin: 6px 0 0; padding: 8px; background: #f3f1ec; border: 1px solid var(--line);
    border-radius: 3px; max-height: 320px; overflow: auto; white-space: pre-wrap; word-break: break-word;
    font: 10.5px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
  .legend { background: var(--card); border: 1px solid var(--line); border-radius: 4px;
    padding: 12px 16px; max-width: 900px; font-size: 13px; }
  .legend dt { font-weight: 600; float: left; clear: left; width: 110px; }
  .legend dd { margin: 0 0 6px 120px; }
`;

function statClass(iou: number, iouStart: number): string {
  if (iou >= iouStart + EPS) return "good";
  if (iou < iouStart - EPS) return "bad";
  return "flat";
}

function transcriptHtml(r: RunResult): string {
  const lines: string[] = [];
  if (r.toolCalls.length) {
    lines.push("TOOL CALLS");
    for (const tc of r.toolCalls) {
      const round = tc && typeof tc.round === "number" ? tc.round : "?";
      const name = tc?.name ?? "?";
      lines.push(`  [r${round}] ${name}(${compactJson(tc?.args)})`);
      lines.push(`        -> ${compactJson(tc?.result, 120)}`);
    }
  }
  if (r.log.length) {
    if (lines.length) lines.push("");
    lines.push("LOG");
    for (const l of r.log) lines.push(`  ${l}`);
  }
  if (!lines.length) return "";
  const count = r.toolCalls.length;
  return `<details class="transcript"><summary>transcript (${count} tool call${count === 1 ? "" : "s"}, ${r.log.length} log line${r.log.length === 1 ? "" : "s"})</summary><pre>${esc(lines.join("\n"))}</pre></details>`;
}

function variantCell(variant: Variant, m: MetaEntry, r: RunResult | null): string {
  if (m.slug === EXEMPLAR_SLUG) {
    return `<td class="cell"><div class="pending">exemplar (held out)</div></td>`;
  }
  if (!r) {
    return `<td class="cell"><div class="pending">pending</div></td>`;
  }
  const png = `results/${variant}/${m.slug}.png`;
  const havePng = fs.existsSync(path.join(OUT, png));
  const img = havePng
    ? `<a href="${png}" target="_blank"><img src="${png}" loading="lazy" alt="${esc(m.name)} — ${variant}"></a>`
    : `<div class="pending">no image</div>`;
  const delta = r.iou - r.iouStart;
  const finish = r.finished
    ? `✓ finished`
    : `✗ ${r.finishReason ? esc(r.finishReason) : "round-limit"}`;
  return `<td class="cell">${img}
    <div class="stats">
      <span class="iou ${statClass(r.iou, r.iouStart)}">${fIou(r.iou)}</span>
      <span>Δ ${fDelta(delta)}</span><br>
      <span class="meta-line">${r.rounds} rounds · ${fCents(r.cost)}¢ · ${finish} · ${r.toolCalls.length} tool call${r.toolCalls.length === 1 ? "" : "s"}</span>
    </div>
    ${transcriptHtml(r)}</td>`;
}

// ---------- build ----------

function build(): void {
  const meta = loadMeta();
  const columns = discoverColumns();
  const results = new Map<string, RunResult>(); // key: column/slug
  for (const v of columns) {
    for (const m of meta) {
      if (m.slug === EXEMPLAR_SLUG) continue;
      const r = loadResult(v, m.slug);
      if (r) results.set(`${v}/${m.slug}`, r);
    }
  }

  const runnable = meta.filter((m) => m.slug !== EXEMPLAR_SLUG).length;
  const stats = columns.map((v) =>
    summarize(v, meta.filter((m) => m.slug !== EXEMPLAR_SLUG)
      .map((m) => results.get(`${v}/${m.slug}`))
      .filter((r): r is RunResult => r != null)),
  );
  const bestMeanIou = Math.max(...stats.map((s) => s.meanIou ?? -Infinity));

  const summaryRows = stats.map((s) => {
    const dash = `<td>–</td>`;
    const { prefix, modelShort } = splitColumn(s.variant);
    const label = modelShort
      ? `${esc(prefix)} <span class="small">${esc(modelShort)}</span>`
      : esc(s.variant);
    return `<tr>
      <td>${label}</td>
      ${s.meanIou != null ? `<td${s.meanIou === bestMeanIou ? ' class="best"' : ""}>${fIou(s.meanIou)}</td>` : dash}
      ${s.meanDelta != null ? `<td>${fDelta(s.meanDelta)}</td>` : dash}
      <td>${s.n} / ${runnable}</td>
      ${s.n ? `<td>${((s.finished / s.n) * 100).toFixed(0)}%</td>` : dash}
      <td>${s.n ? s.vandalism : "–"}</td>
      ${s.meanRounds != null ? `<td>${s.meanRounds.toFixed(1)}</td>` : dash}
      ${s.meanCostCents != null ? `<td>${s.meanCostCents.toFixed(2)}¢</td>` : dash}
      <td>$${s.totalCostDollars.toFixed(4)}</td>
    </tr>`;
  }).join("\n");

  const columnHeader = (v: Variant): string => {
    const { prefix, modelShort } = splitColumn(v);
    return modelShort
      ? `<th class="phase2-col">${esc(prefix)}<br><span class="small">${esc(modelShort)}</span></th>`
      : `<th class="canonical-col">${esc(v)}</th>`;
  };
  const gridHeader = `<tr><th>Image</th><th>Start (auto-pass)</th><th>Human GT</th>${columns.map(columnHeader).join("")}</tr>`;

  const gridRows = meta.map((m) => {
    const isEx = m.slug === EXEMPLAR_SLUG;
    const startPng = `start/${m.slug}.png`;
    const gtPng = `gt/${m.slug}.png`;
    const refCell = (png: string, label: string) =>
      fs.existsSync(path.join(OUT, png))
        ? `<td class="cell"><a href="${png}" target="_blank"><img src="${png}" loading="lazy" alt="${esc(m.name)} — ${label}"></a>${label === "start" ? `<div class="stats"><span class="meta-line">IoU vs GT: ${fIou(m.startVsGtIoU)}</span></div>` : ""}</td>`
        : `<td class="cell"><div class="pending">missing</div></td>`;
    return `<tr>
      <td class="rowname">${esc(m.name)}<span class="slug">${esc(m.slug)}</span>${isEx ? `<span class="exemplar-tag">held-out exemplar</span>` : ""}</td>
      ${refCell(startPng, "start")}
      ${refCell(gtPng, "gt")}
      ${columns.map((v) => variantCell(v, m, results.get(`${v}/${m.slug}`) ?? null)).join("\n")}
    </tr>`;
  }).join("\n");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>artboy — agent prompt experiment</title>
<style>${CSS}</style>
</head>
<body>
<h1>artboy — agent prompt experiment</h1>
<p class="sub">Agentic vision model repairs scanned ink portraits under 4 prompt variants. Generated ${new Date().toISOString()}. ${results.size} result${results.size === 1 ? "" : "s"} loaded (${runnable} images × ${columns.length} columns = ${runnable * columns.length} expected).</p>

<h2>Summary</h2>
<table class="summary">
  <tr><th>Variant</th><th>Mean IoU</th><th>Mean ΔIoU</th><th>Runs</th><th>Finish rate</th><th>Vandalism</th><th>Mean rounds</th><th>Mean cost</th><th>Total cost</th></tr>
${summaryRows}
</table>

<h2>Results</h2>
<table class="grid">
${gridHeader}
${gridRows}
</table>

<h2>Legend</h2>
<div class="legend"><dl>
  <dt>IoU</dt><dd>Intersection-over-union of the run's fill mask against the human expert's ground truth (1.0 = pixel-identical). Green = improved on the start by &gt; ${EPS}; gray = within ±${EPS} of the start; red = worse than the start.</dd>
  <dt>ΔIoU</dt><dd>iou − iouStart: how much the agent changed agreement with GT relative to the automatic starting pass. Positive = improvement.</dd>
  <dt>Vandalism</dt><dd>Runs where iou &lt; iouStart − ${EPS}: the agent made the image <em>worse</em> than doing nothing. The most important failure mode.</dd>
  <dt>Exemplar</dt><dd>‘mary-keitany’ is the held-out worked example shown to the ‘example’ / ‘example-images’ prompts, so it is excluded from all runs.</dd>
  <dt>@model</dt><dd>@model columns are phase-2 runs of the same prompt variant on cheaper models (Sonnet 5 is the default for unsuffixed columns).</dd>
</dl></div>
</body>
</html>
`;

  const outPath = path.join(OUT, "report.html");
  fs.writeFileSync(outPath, html);
  console.log(`Wrote ${outPath} (${results.size} results, ${meta.length} images, ${columns.length} columns: ${columns.join(", ")})`);
}

build();
