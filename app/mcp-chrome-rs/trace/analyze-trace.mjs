#!/usr/bin/env node
// Performance-trace insight for `mcp-chrome` — the one piece that still runs on Node.
//
// The DevTools trace engine (chrome-devtools-frontend) is a large JS library that cannot
// reasonably be ported, so the Rust server spawns this script only when the extension asks
// for `analyzeTrace` (performance_analyze_insight): zero idle cost.
//
//   node analyze-trace.mjs <trace.json> [insightName]
//
// Prints {"summary": "...", "insight"?: "..."} on stdout; on failure prints the error on
// stderr and exits 1. Same logic as native-server/src/trace-analyzer.ts.
//
// chrome-devtools-frontend is resolved normally from this script's location first, then
// from $MCP_CHROME_DEVTOOLS_FRONTEND (a package directory), then from the legacy
// app/native-server/node_modules install.

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PKG = 'chrome-devtools-frontend';
const MODULES = {
  trace: 'front_end/models/trace/trace.js',
  traceFmt: 'front_end/models/ai_assistance/data_formatters/PerformanceTraceFormatter.js',
  insightFmt: 'front_end/models/ai_assistance/data_formatters/PerformanceInsightFormatter.js',
  aiContext: 'front_end/models/ai_assistance/performance/AIContext.js',
};

async function loadDevtools() {
  const here = dirname(fileURLToPath(import.meta.url));
  const roots = [
    process.env.MCP_CHROME_DEVTOOLS_FRONTEND,
    join(here, '..', 'node_modules', PKG),
    join(here, '..', '..', 'native-server', 'node_modules', PKG),
  ].filter((r) => r && existsSync(r));
  const attempts = [(rel) => `${PKG}/${rel}`, ...roots.map((r) => (rel) => pathToFileURL(join(r, rel)).href)];
  let lastError;
  for (const spec of attempts) {
    try {
      const [trace, traceFmt, insightFmt, aiContext] = await Promise.all(
        Object.values(MODULES).map((rel) => import(spec(rel))),
      );
      return { trace, traceFmt, insightFmt, aiContext };
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(
    `${PKG} not found (install it next to this script or set MCP_CHROME_DEVTOOLS_FRONTEND): ${lastError?.message}`,
  );
}

async function main() {
  const [file, insightName] = process.argv.slice(2);
  if (!file) throw new Error('usage: analyze-trace.mjs <trace.json> [insightName]');
  const { trace: TraceEngine, traceFmt, insightFmt, aiContext } = await loadDevtools();
  const { PerformanceTraceFormatter } = traceFmt;
  const { PerformanceInsightFormatter } = insightFmt;
  const { AgentFocus } = aiContext;

  const json = JSON.parse(readFileSync(file, 'utf-8'));
  const events = Array.isArray(json) ? json : json.traceEvents;
  if (!events || !Array.isArray(events)) {
    throw new Error('Invalid trace format: expected array or {traceEvents: []}');
  }
  const engine = TraceEngine.TraceModel.Model.createWithAllHandlers();
  await engine.parse(events);
  const parsedTrace = engine.parsedTrace();
  if (!parsedTrace) throw new Error('No parsed trace returned by engine');
  const insights = parsedTrace.insights ?? null;

  const summary = new PerformanceTraceFormatter(AgentFocus.fromParsedTrace(parsedTrace)).formatTraceSummary();
  const out = { summary };
  if (insightName) {
    try {
      if (!insights) throw new Error('No insights available for this trace');
      const mainNavId = parsedTrace.data?.Meta?.mainFrameNavigations?.at(0)?.args?.data?.navigationId;
      const set = insights.get(mainNavId ?? TraceEngine.Types.Events.NO_NAVIGATION);
      const model = set?.model || {};
      if (!(insightName in model)) throw new Error(`Insight not found: ${insightName}`);
      out.insight = new PerformanceInsightFormatter(
        AgentFocus.fromParsedTrace(parsedTrace),
        model[insightName],
      ).formatInsight();
    } catch {
      // A missing insight still returns the summary, as before.
    }
  }
  process.stdout.write(JSON.stringify(out));
}

main().catch((e) => {
  process.stderr.write(`${e?.message || String(e)}\n`);
  process.exit(1);
});
