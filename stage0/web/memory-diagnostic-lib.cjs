'use strict';

/**
 * Shared diagnostic convergence & contract definitions used by BOTH:
 *   - stage0/web/diagnose-desktop-js-heap.mjs (producer)
 *   - stage0/web/editor/verify-stage1-016.cjs (verifier)
 *
 * Centralizing these rules prevents producer/verifier drift and guarantees the
 * verifier recomputes convergence directly from raw checkpoint measurements
 * instead of trusting self-reported flags or caps.
 */

const DIAGNOSTIC_KIND = 'isolated-non-formal-v8-heap-diagnostic';

const DIAGNOSTIC_MODE_METRICS = Object.freeze({
  'desktop-web': Object.freeze(['jsHeapMB', 'wasmSbrkMB']),
  'worker-main-page': Object.freeze(['mainPageJsHeapMB']),
});

const ENVIRONMENT_TO_DIAGNOSTIC_MODE = Object.freeze({
  'desktop-web-chrome': 'desktop-web',
  'chrome-dedicated-worker-minigame': 'worker-main-page',
});

// Verifier-owned explained-growth ceilings (MB).
// Diagnostics may declare a tighter cap, NEVER a looser cap or omit it.
const VERIFIER_MAX_EXPLAINED_NET_MB = Object.freeze({
  jsHeapMB: 0.75,
  wasmSbrkMB: 0.25,
  mainPageJsHeapMB: 0.30,
});

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isSha256Hex(v) {
  return typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);
}

/**
 * Recompute convergence metrics and boolean verdict directly from checkpoint rows.
 * Returns { valid: false, reason } when required checkpoint fields or structure are missing.
 */
function evaluateDiagnosticCheckpoints(mode, checkpoints) {
  if (!Object.prototype.hasOwnProperty.call(DIAGNOSTIC_MODE_METRICS, mode)) {
    return { valid: false, reason: `unsupported diagnostic mode '${mode}'` };
  }
  if (!Array.isArray(checkpoints)) {
    return { valid: false, reason: 'checkpoints must be an array' };
  }
  const minCheckpoints = mode === 'desktop-web' ? 3 : 2;
  if (checkpoints.length < minCheckpoints) {
    return {
      valid: false,
      reason: `mode '${mode}' requires at least ${minCheckpoints} checkpoints, got ${checkpoints.length}`,
    };
  }

  let prevRound = 0;
  for (let i = 0; i < checkpoints.length; i++) {
    const c = checkpoints[i];
    if (!c || typeof c !== 'object') {
      return { valid: false, reason: `checkpoint[${i}] is not an object` };
    }
    if (!Number.isInteger(c.targetRound) || c.targetRound <= prevRound) {
      return { valid: false, reason: `checkpoint[${i}].targetRound (${c.targetRound}) must be a strictly increasing positive integer` };
    }
    prevRound = c.targetRound;
    if (!isFiniteNum(c.afterGcUsedMB) || c.afterGcUsedMB < 0) {
      return { valid: false, reason: `checkpoint[${i}] missing valid afterGcUsedMB` };
    }
    if (!isFiniteNum(c.wasmSbrkMB) || c.wasmSbrkMB <= 0) {
      return { valid: false, reason: `checkpoint[${i}] missing valid wasmSbrkMB` };
    }
    if (!Number.isInteger(c.godotObjectCount) || c.godotObjectCount <= 0) {
      return { valid: false, reason: `checkpoint[${i}] missing valid godotObjectCount` };
    }
    if (!Number.isInteger(c.godotResourceCacheCount) || c.godotResourceCacheCount < 0) {
      return { valid: false, reason: `checkpoint[${i}] missing valid godotResourceCacheCount` };
    }
  }

  const firstCp = checkpoints[0];
  const lastCp = checkpoints[checkpoints.length - 1];
  const deltaAfterGcFirstToLastMB = Number((lastCp.afterGcUsedMB - firstCp.afterGcUsedMB).toFixed(4));
  const afterGcValues = checkpoints.map(c => c.afterGcUsedMB);
  const afterGcRangeMB = Number((Math.max(...afterGcValues) - Math.min(...afterGcValues)).toFixed(4));
  const stepDeltasAfterGcMB = [];
  for (let i = 1; i < checkpoints.length; i++) {
    stepDeltasAfterGcMB.push(Number((checkpoints[i].afterGcUsedMB - checkpoints[i - 1].afterGcUsedMB).toFixed(4)));
  }
  const sbrkDeltaFirstToLastMB = Number((lastCp.wasmSbrkMB - firstCp.wasmSbrkMB).toFixed(4));
  const objectsFlat = checkpoints.every(c => c.godotObjectCount === firstCp.godotObjectCount);
  const cacheFlat = checkpoints.every(c => c.godotResourceCacheCount === firstCp.godotResourceCacheCount);

  let boundedOrConverging = false;
  if (mode === 'desktop-web') {
    const firstStep = stepDeltasAfterGcMB[0];
    const lastStep = stepDeltasAfterGcMB[stepDeltasAfterGcMB.length - 1];
    const jsConverging = deltaAfterGcFirstToLastMB <= 0.30 && (lastStep <= 0.05 || lastStep < firstStep);
    const sbrkBounded = sbrkDeltaFirstToLastMB <= 0.20 && objectsFlat && cacheFlat;
    boundedOrConverging = jsConverging && sbrkBounded;
  } else {
    boundedOrConverging = afterGcRangeMB <= 0.05 && objectsFlat && cacheFlat;
  }

  return {
    valid: true,
    mode,
    checkpointCount: checkpoints.length,
    deltaAfterGcFirstToLastMB,
    afterGcRangeMB,
    stepDeltasAfterGcMB,
    sbrkDeltaFirstToLastMB,
    objectsFlat,
    cacheFlat,
    boundedOrConverging,
  };
}

module.exports = {
  DIAGNOSTIC_KIND,
  DIAGNOSTIC_MODE_METRICS,
  ENVIRONMENT_TO_DIAGNOSTIC_MODE,
  VERIFIER_MAX_EXPLAINED_NET_MB,
  isSha256Hex,
  evaluateDiagnosticCheckpoints,
};
