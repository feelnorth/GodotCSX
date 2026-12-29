'use strict';

/**
 * Shared deterministic parser for WeChat DevTools scene-soak raw capture records.
 *
 * Used by BOTH:
 *   - stage0/minigame/capture-devtools-diagnostic.cjs (deriving NDJSON + summary from raw capture)
 *   - stage0/web/editor/verify-stage1-016.cjs (independently recomputing every business event
 *     directly from raw capture and asserting 1:1 equivalence against derived NDJSON & summary)
 *
 * Unrelated sampling/diagnostic lines (e.g. GODOTCSX_MEMORY_SAMPLE, GODOTCSX_HOST_TOUCH,
 * GODOTCSX_GODOT_INPUT, engine banner lines) are ignored (`matched: false`) and preserved
 * untouched in the raw capture file.
 */

const JSON_SOAK_EVENT_PREFIXES = [
  { prefix: 'GODOTCSX_SOAK_CONFIG=', type: 'GODOTCSX_SOAK_CONFIG' },
  { prefix: 'GODOTCSX_SOAK_BASELINE=', type: 'GODOTCSX_SOAK_BASELINE' },
  { prefix: 'GODOTCSX_SOAK_HEARTBEAT=', type: 'GODOTCSX_SOAK_HEARTBEAT' },
  { prefix: 'GODOTCSX_SOAK_ROUND=', type: 'GODOTCSX_SOAK_ROUND' },
  { prefix: 'GODOTCSX_SOAK_FINAL=', type: 'GODOTCSX_SOAK_FINAL' },
  { prefix: 'GODOTCSX_SCENE_SOAK_SUMMARY=', type: 'GODOTCSX_SCENE_SOAK_SUMMARY' },
  { prefix: 'GODOTCSX_SOAK_POST_GC=', type: 'GODOTCSX_SOAK_POST_GC' },
];

const NON_JSON_SOAK_EVENT_PREFIXES = [
  { prefix: 'GODOTCSX_SOAK_READY_FOR_POST_TOUCH=', type: 'GODOTCSX_SOAK_READY_FOR_POST_TOUCH' },
  { prefix: 'GODOTCSX_SOAK_POST_TOUCH=', type: 'GODOTCSX_SOAK_POST_TOUCH' },
  { prefix: 'GODOTCSX_CSHARP_TOUCH ', type: 'GODOTCSX_CSHARP_TOUCH' },
  { prefix: 'GODOTCSX_HUD_TOUCH_FEEDBACK ', type: 'GODOTCSX_HUD_TOUCH_FEEDBACK' },
  { prefix: 'GODOTCSX_CHECK_SCENE_SOAK=', type: 'GODOTCSX_CHECK_SCENE_SOAK' },
];

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFatalCaptureRecord(rec) {
  if (!rec || typeof rec !== 'object') return false;
  if (rec.level === 'error') return true;
  const text = typeof rec.text === 'string' ? rec.text : '';
  return (
    text.startsWith('GODOTCSX_CHECK_SCENE_SOAK=FAIL')
    || text.startsWith('GODOTCSX_MINIGAME=FAIL')
    || text.startsWith('GODOTCSX_UNCAUGHT_ERROR')
    || text.startsWith('GODOTCSX_UNHANDLED_REJECTION')
    || text.startsWith('GODOTCSX_DIAG_FATAL')
  );
}

function parseDevToolsSoakRecord(rec, recIdx, { strict = true } = {}) {
  const text = typeof rec?.text === 'string' ? rec.text : '';
  for (const spec of JSON_SOAK_EVENT_PREFIXES) {
    if (text.startsWith(spec.prefix)) {
      const jsonText = text.slice(spec.prefix.length);
      let parsed = null;
      let parseError = null;
      try {
        parsed = JSON.parse(jsonText);
        if (!isPlainObject(parsed)) {
          parseError = `expected JSON object payload for ${spec.type} at raw capture[${recIdx}]`;
          parsed = null;
        }
      } catch (err) {
        parseError = `invalid JSON payload for ${spec.type} at raw capture[${recIdx}]: ${err.message}`;
      }
      if (parseError && strict) {
        throw new Error(parseError);
      }
      return {
        matched: true,
        expectsJsonPayload: true,
        parseError,
        captureRecordIndex: recIdx,
        type: spec.type,
        t: rec.t,
        tMono: rec.tMono,
        raw: text,
        payload: parsed,
      };
    }
  }
  for (const spec of NON_JSON_SOAK_EVENT_PREFIXES) {
    if (text.startsWith(spec.prefix)) {
      return {
        matched: true,
        expectsJsonPayload: false,
        parseError: null,
        captureRecordIndex: recIdx,
        type: spec.type,
        t: rec.t,
        tMono: rec.tMono,
        raw: text,
        payload: null,
      };
    }
  }
  return { matched: false };
}

function extractDevToolsSoakEvents(records, { strict = true } = {}) {
  if (!Array.isArray(records)) {
    throw new Error('extractDevToolsSoakEvents requires an array of raw capture records');
  }
  const events = [];
  const fatalRecords = [];
  const parseErrors = [];
  const singletons = {
    soakConfig: null,
    soakBaseline: null,
    soakFinal: null,
    soakSummary: null,
    soakPostGc: null,
  };
  const singletonCounts = {
    GODOTCSX_SOAK_CONFIG: 0,
    GODOTCSX_SOAK_BASELINE: 0,
    GODOTCSX_SOAK_FINAL: 0,
    GODOTCSX_SCENE_SOAK_SUMMARY: 0,
    GODOTCSX_SOAK_POST_GC: 0,
    GODOTCSX_CHECK_SCENE_SOAK: 0,
  };

  for (let recIdx = 0; recIdx < records.length; recIdx++) {
    const rec = records[recIdx];
    if (isFatalCaptureRecord(rec)) {
      fatalRecords.push({ captureRecordIndex: recIdx, level: rec?.level ?? null, text: String(rec?.text || '').slice(0, 240) });
    }
    const parsed = parseDevToolsSoakRecord(rec, recIdx, { strict });
    if (!parsed.matched) continue;
    if (parsed.parseError) {
      parseErrors.push({ captureRecordIndex: recIdx, type: parsed.type, error: parsed.parseError });
    }
    if (Object.prototype.hasOwnProperty.call(singletonCounts, parsed.type)) {
      singletonCounts[parsed.type]++;
    }
    if (parsed.type === 'GODOTCSX_SOAK_CONFIG' && parsed.payload) singletons.soakConfig = parsed.payload;
    else if (parsed.type === 'GODOTCSX_SOAK_BASELINE' && parsed.payload) singletons.soakBaseline = parsed.payload;
    else if (parsed.type === 'GODOTCSX_SOAK_FINAL' && parsed.payload) singletons.soakFinal = parsed.payload;
    else if (parsed.type === 'GODOTCSX_SCENE_SOAK_SUMMARY' && parsed.payload) singletons.soakSummary = parsed.payload;
    else if (parsed.type === 'GODOTCSX_SOAK_POST_GC' && parsed.payload) singletons.soakPostGc = parsed.payload;
    events.push(parsed);
  }

  return { events, singletons, singletonCounts, fatalRecords, parseErrors };
}

module.exports = {
  JSON_SOAK_EVENT_PREFIXES,
  NON_JSON_SOAK_EVENT_PREFIXES,
  isFatalCaptureRecord,
  parseDevToolsSoakRecord,
  extractDevToolsSoakEvents,
};
