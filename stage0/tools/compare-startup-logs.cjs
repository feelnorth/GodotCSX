'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DIAGNOSTIC_PATTERNS = [
  /\bERROR:/i,
  /\bWARNING:/i,
  /\bSCRIPT ERROR:/i,
  /\bUSER ERROR:/i,
  /\bUSER WARNING:/i,
  /Cannot instantiate class/i,
  /No loader found for resource/i,
  /Failed loading resource/i,
  /Cannot open file/i,
  /Class '[^']+' not found/i,
  /TypeError:/,
  /ReferenceError:/,
  /RuntimeError:/,
  /=FAIL\b/,
  /GODOTCSX_GODOT_BINDINGS=FAIL/,
];

// Benign expected markers that contain words like "FAIL" or "disabled" in non-error contexts.
const BENIGN_EXACT_OR_PREFIX = [
  /^GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP$/,
  /^GODOTCSX_STARTUP_TIMELINE=/,
  /^GODOTCSX_AUDIO_DRIVER=/,
  /^GODOTCSX_SCENE_DATA_STATE\b/,
  /^GODOTCSX_DATA_PATCH_STATUS=/,
  /^GODOTCSX_WECHAT_DIAGNOSTIC_WRAPPER=/,
  /^\/__w\/1\/s\/src\/runtime\/src\/mono\/mono\/profiler\/browser\.c:\d+\s+<disabled>$/,
];

function withLevel(value, level) {
  const line = String(value);
  if (/^(?:warn|warning)$/i.test(level)) return 'WARNING: ' + line;
  if (/^(?:error|exception|fatal)$/i.test(level)) return 'ERROR: ' + line;
  return line;
}

function extractConsoleLinesFromArtifact(fileOrLines) {
  if (Array.isArray(fileOrLines)) return fileOrLines.map(String);
  const raw = fs.readFileSync(fileOrLines, 'utf8').replace(/^\uFEFF/, '');
  if (fileOrLines.endsWith('.json')) {
    const parsed = JSON.parse(raw);
    const events = Array.isArray(parsed.events) ? parsed.events : parsed.records;
    if (Array.isArray(events)) {
      const out = [];
      for (const ev of events) {
        const level = ev?.level || ev?.type;
        if (ev && ev.type === 'console' && Array.isArray(ev.values)) {
          for (const v of ev.values) out.push(withLevel(v, level));
        } else if (ev && typeof ev.line === 'string') {
          out.push(withLevel(ev.line, level));
        } else if (ev && typeof ev.text === 'string') {
          out.push(withLevel(ev.text, level));
        } else if (ev && typeof ev.message === 'string') {
          out.push(withLevel(ev.message, level));
        } else if (typeof ev === 'string') {
          out.push(ev);
        }
      }
      if (out.length > 0) {
        // DevTools normally mirrors records in lines. Include any extra diagnostics.
        if (Array.isArray(parsed.lines)) {
          const recorded = new Set(out);
          for (const line of parsed.lines.map(String)) {
            if (isDiagnosticLine(line) && !recorded.has(line)) out.push(line);
          }
        }
        return out;
      }
    }
    if (Array.isArray(parsed.lines)) return parsed.lines.map(String);
    if (Array.isArray(parsed.consoleLines)) return parsed.consoleLines.map(String);
    if (typeof parsed.rawText === 'string') return parsed.rawText.split(/\r?\n/);
  }
  return raw.split(/\r?\n/);
}

function normalizeDiagnosticLine(line) {
  return String(line)
    .trim()
    .replace(/\b0x[0-9a-fA-F]+\b/g, '0xHEX')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>')
    .replace(/\bt=\d+(?:\.\d+)?ms\b/g, 't=<MS>ms')
    .replace(/\bdiag-[0-9a-f]+\b/gi, 'diag-<ID>');
}

function isDiagnosticLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return false;
  for (const ok of BENIGN_EXACT_OR_PREFIX) {
    if (ok.test(trimmed)) return false;
  }
  return DIAGNOSTIC_PATTERNS.some(re => re.test(trimmed));
}

function compareStartupLogs({ label, baselineInput, candidateInput }) {
  const baselineLines = extractConsoleLinesFromArtifact(baselineInput);
  const candidateLines = extractConsoleLinesFromArtifact(candidateInput);

  const baselineDiagnostics = baselineLines.filter(isDiagnosticLine);
  const candidateDiagnostics = candidateLines.filter(isDiagnosticLine);

  const baselineNormSet = new Set(baselineDiagnostics.map(normalizeDiagnosticLine));
  const newDiagnostics = candidateDiagnostics.filter(line => !baselineNormSet.has(normalizeDiagnosticLine(line)));

  const candidateNormSet = new Set(candidateDiagnostics.map(normalizeDiagnosticLine));
  const resolvedDiagnostics = baselineDiagnostics.filter(line => !candidateNormSet.has(normalizeDiagnosticLine(line)));

  const hasBindingsPass = candidateLines.some(l => /\bGODOTCSX_GODOT_BINDINGS=PASS\b/.test(l));
  const hasBindingsFail = candidateLines.some(l => /GODOTCSX_GODOT_BINDINGS=FAIL/.test(l));

  return {
    label,
    baselineLineCount: baselineLines.length,
    candidateLineCount: candidateLines.length,
    baselineDiagnosticCount: baselineDiagnostics.length,
    candidateDiagnosticCount: candidateDiagnostics.length,
    newDiagnosticCount: newDiagnostics.length,
    resolvedDiagnosticCount: resolvedDiagnostics.length,
    baselineDiagnostics,
    candidateDiagnostics,
    newDiagnostics,
    resolvedDiagnostics,
    bindingsPassObserved: hasBindingsPass,
    bindingsFailObserved: hasBindingsFail,
    passed: newDiagnostics.length === 0 && hasBindingsPass && !hasBindingsFail,
  };
}

function parseArgs(argv) {
  const opts = { label: 'startup', output: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--label') opts.label = argv[++i];
    else if (a === '--baseline') opts.baselineInput = argv[++i];
    else if (a === '--candidate') opts.candidateInput = argv[++i];
    else if (a === '--output') opts.output = argv[++i];
    else throw new Error(`Unknown option: ${a}`);
  }
  if (!opts.baselineInput || !opts.candidateInput) {
    throw new Error('Usage: node compare-startup-logs.cjs --label <name> --baseline <path> --candidate <path> [--output <json>]');
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  const report = compareStartupLogs(opts);
  if (opts.output) {
    fs.mkdirSync(path.dirname(path.resolve(opts.output)), { recursive: true });
    fs.writeFileSync(opts.output, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exit(1);
}

module.exports = {
  compareStartupLogs,
  extractConsoleLinesFromArtifact,
  isDiagnosticLine,
  normalizeDiagnosticLine,
};
