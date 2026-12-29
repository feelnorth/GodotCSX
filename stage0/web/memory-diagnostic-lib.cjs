'use strict';

/**
 * Shared diagnostic convergence & contract definitions used by BOTH:
 *   - stage0/web/diagnose-desktop-js-heap.mjs (producer)
 *   - stage0/web/editor/verify-stage1-016.cjs (verifier)
 *
 * STAGE1-017 v2 upgrade:
 *   - Validates actual observed checkpoint rounds (`observedRound`, strictly
 *     increasing, >= targetRound, <= roundsConfigured) and computes every
 *     per-segment and overall slope from actual observed round intervals.
 *   - Evaluates JS heap (`afterGcUsedMB`) AND WASM allocator (`wasmSbrkMB`)
 *     INDEPENDENTLY so sustained linear growth in either series is rejected
 *     even if the other plateaus or stays under the hard total cap.
 *   - Allows realistic step-function allocator expansion followed by plateau.
 *   - Distinguishes `confirmed_growth` vs `insufficient_convergence_evidence`
 *     vs `converging_or_plateau` / `flat_within_noise` / `declining_or_bounded`.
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

// Convergence & noise-floor policy constants (MB and MB/round).
const CONVERGENCE_RULES = Object.freeze({
  noiseFloorRangeMB: 0.015,
  desktopMaxTotalAfterGcDeltaMB: 0.30,
  desktopMaxSbrkDeltaMB: 0.20,
  workerMaxAfterGcRangeMB: 0.05,
  convergedTailSlopeMBPerRound: 0.00035,
  minDecelerationRatio: 0.50,
  confirmedLeakSlopeMBPerRound: 0.002,
});

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isSha256Hex(v) {
  return typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);
}

function round4(v) {
  return Number(v.toFixed(4));
}

function round6(v) {
  return Number(v.toFixed(6));
}

function evaluateSeriesConvergence(sampleRounds, values, {
  seriesName,
  maxTotalDeltaMB = null,
  maxRangeMB = null,
} = {}) {
  const totalRoundSpan = sampleRounds[sampleRounds.length - 1] - sampleRounds[0];
  const deltaFirstToLastMB = round4(values[values.length - 1] - values[0]);
  const overallSlopeMBPerRound = round6(deltaFirstToLastMB / totalRoundSpan);
  const rangeMB = round4(Math.max(...values) - Math.min(...values));

  const stepDeltasMB = [];
  const segmentMetrics = [];
  for (let i = 1; i < values.length; i++) {
    const roundSpan = sampleRounds[i] - sampleRounds[i - 1];
    const deltaMB = round4(values[i] - values[i - 1]);
    const slopeMBPerRound = round6(deltaMB / roundSpan);
    stepDeltasMB.push(deltaMB);
    segmentMetrics.push({
      fromRound: sampleRounds[i - 1],
      toRound: sampleRounds[i],
      roundSpan,
      deltaMB,
      slopeMBPerRound,
    });
  }

  const slopes = segmentMetrics.map(s => s.slopeMBPerRound);
  const lastSlope = slopes[slopes.length - 1];
  const earlierSlopes = slopes.slice(0, -1);
  const maxEarlierSlope = earlierSlopes.length > 0 ? Math.max(...earlierSlopes) : lastSlope;
  const decelerationRatio = maxEarlierSlope > 0 ? round4(lastSlope / maxEarlierSlope) : null;

  let boundedOrConverging = false;
  let classification = 'insufficient_convergence_evidence';
  let decisionBasis = '';

  if (maxTotalDeltaMB !== null && deltaFirstToLastMB > maxTotalDeltaMB) {
    boundedOrConverging = false;
    classification = 'confirmed_growth';
    decisionBasis = `${seriesName} net delta ${deltaFirstToLastMB} MB exceeded cap ${maxTotalDeltaMB} MB (overallSlope=${overallSlopeMBPerRound} MB/round).`;
  } else if (maxRangeMB !== null && rangeMB > maxRangeMB) {
    boundedOrConverging = false;
    classification = 'confirmed_growth';
    decisionBasis = `${seriesName} peak-to-peak range ${rangeMB} MB exceeded cap ${maxRangeMB} MB.`;
  } else if (rangeMB <= CONVERGENCE_RULES.noiseFloorRangeMB) {
    boundedOrConverging = true;
    classification = 'flat_within_noise';
    decisionBasis = `${seriesName} peak-to-peak range ${rangeMB} MB is within noise floor (${CONVERGENCE_RULES.noiseFloorRangeMB} MB).`;
  } else if (deltaFirstToLastMB <= 0 && lastSlope <= CONVERGENCE_RULES.convergedTailSlopeMBPerRound) {
    boundedOrConverging = true;
    classification = deltaFirstToLastMB < -0.005 ? 'declining_or_bounded' : 'flat_within_noise';
    decisionBasis = `${seriesName} net delta ${deltaFirstToLastMB} MB is non-positive with tail slope ${lastSlope} MB/round.`;
  } else {
    const tailSlopeBounded = lastSlope <= CONVERGENCE_RULES.convergedTailSlopeMBPerRound;
    const decelerated = lastSlope <= 0 || (earlierSlopes.length > 0 && maxEarlierSlope > 0 && lastSlope <= maxEarlierSlope * CONVERGENCE_RULES.minDecelerationRatio);
    if (tailSlopeBounded && decelerated) {
      boundedOrConverging = true;
      classification = 'converging_or_plateau';
      decisionBasis = `${seriesName} bounded/converging: delta=${deltaFirstToLastMB} MB, tailSlope=${lastSlope} MB/round <= ${CONVERGENCE_RULES.convergedTailSlopeMBPerRound}, decelerationRatio=${decelerationRatio ?? 0} <= ${CONVERGENCE_RULES.minDecelerationRatio}.`;
    } else {
      boundedOrConverging = false;
      classification = overallSlopeMBPerRound >= CONVERGENCE_RULES.confirmedLeakSlopeMBPerRound
        ? 'confirmed_growth'
        : 'insufficient_convergence_evidence';
      decisionBasis = `${seriesName} did not demonstrate plateau/deceleration: delta=${deltaFirstToLastMB} MB, overallSlope=${overallSlopeMBPerRound} MB/round, tailSlope=${lastSlope} MB/round (cap ${CONVERGENCE_RULES.convergedTailSlopeMBPerRound}), maxEarlierSlope=${maxEarlierSlope} MB/round, ratio=${decelerationRatio ?? 'n/a'} (cap ${CONVERGENCE_RULES.minDecelerationRatio}).`;
    }
  }

  return {
    seriesName,
    totalRoundSpan,
    deltaFirstToLastMB,
    overallSlopeMBPerRound,
    rangeMB,
    stepDeltasMB,
    segmentMetrics,
    maxEarlierSlopeMBPerRound: round6(maxEarlierSlope),
    tailSlopeMBPerRound: round6(lastSlope),
    decelerationRatio,
    classification,
    decisionBasis,
    boundedOrConverging,
  };
}

/**
 * Recompute per-segment slopes, overall slope, noise handling, classification,
 * and boolean convergence verdict directly from raw checkpoint rows using
 * ACTUAL observed checkpoint rounds (`observedRound`), evaluating JS heap and
 * WASM `sbrk` independently.
 */
function evaluateDiagnosticCheckpoints(mode, checkpoints, {
  roundsConfigured = null,
  requireObservedRound = false,
} = {}) {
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

  const anyHasObserved = checkpoints.some(c => c && c.observedRound !== undefined && c.observedRound !== null);
  const mustHaveObserved = requireObservedRound || anyHasObserved;

  let prevTarget = 0;
  let prevSample = 0;
  const sampleRounds = [];
  for (let i = 0; i < checkpoints.length; i++) {
    const c = checkpoints[i];
    if (!c || typeof c !== 'object') {
      return { valid: false, reason: `checkpoint[${i}] is not an object` };
    }
    if (!Number.isInteger(c.targetRound) || c.targetRound <= prevTarget) {
      return { valid: false, reason: `checkpoint[${i}].targetRound (${c.targetRound}) must be a strictly increasing positive integer` };
    }
    prevTarget = c.targetRound;

    let sampleRound = c.targetRound;
    if (mustHaveObserved) {
      if (!Number.isInteger(c.observedRound) || c.observedRound <= 0) {
        return { valid: false, reason: `checkpoint[${i}].observedRound (${c.observedRound}) must be a positive integer` };
      }
      if (c.observedRound <= prevSample) {
        return { valid: false, reason: `checkpoint[${i}].observedRound (${c.observedRound}) must be strictly greater than previous observedRound (${prevSample})` };
      }
      if (c.observedRound < c.targetRound) {
        return { valid: false, reason: `checkpoint[${i}].observedRound (${c.observedRound}) cannot precede targetRound (${c.targetRound})` };
      }
      sampleRound = c.observedRound;
    } else if (sampleRound <= prevSample) {
      return { valid: false, reason: `checkpoint[${i}] sample round (${sampleRound}) must be strictly increasing` };
    }
    if (Number.isInteger(roundsConfigured) && roundsConfigured > 0 && sampleRound > roundsConfigured) {
      return { valid: false, reason: `checkpoint[${i}] sample round (${sampleRound}) exceeds roundsConfigured (${roundsConfigured})` };
    }
    prevSample = sampleRound;
    sampleRounds.push(sampleRound);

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
  const objectsFlat = checkpoints.every(c => c.godotObjectCount === firstCp.godotObjectCount);
  const cacheFlat = checkpoints.every(c => c.godotResourceCacheCount === firstCp.godotResourceCacheCount);

  const jsHeapEvaluation = evaluateSeriesConvergence(
    sampleRounds,
    checkpoints.map(c => c.afterGcUsedMB),
    mode === 'desktop-web'
      ? { seriesName: 'jsHeapAfterGc', maxTotalDeltaMB: CONVERGENCE_RULES.desktopMaxTotalAfterGcDeltaMB }
      : { seriesName: 'workerMainPageJsHeapAfterGc', maxRangeMB: CONVERGENCE_RULES.workerMaxAfterGcRangeMB }
  );

  const sbrkEvaluation = evaluateSeriesConvergence(
    sampleRounds,
    checkpoints.map(c => c.wasmSbrkMB),
    { seriesName: 'wasmSbrk', maxTotalDeltaMB: CONVERGENCE_RULES.desktopMaxSbrkDeltaMB }
  );

  let boundedOrConverging = false;
  let classification = 'insufficient_convergence_evidence';
  let decisionBasis = '';

  if (!objectsFlat || !cacheFlat) {
    boundedOrConverging = false;
    classification = 'confirmed_growth';
    decisionBasis = `Native Godot object/cache check failed: objectsFlat=${objectsFlat}, cacheFlat=${cacheFlat}.`;
  } else if (!jsHeapEvaluation.boundedOrConverging || !sbrkEvaluation.boundedOrConverging) {
    boundedOrConverging = false;
    classification = (jsHeapEvaluation.classification === 'confirmed_growth' || sbrkEvaluation.classification === 'confirmed_growth')
      ? 'confirmed_growth'
      : 'insufficient_convergence_evidence';
    const reasons = [];
    if (!jsHeapEvaluation.boundedOrConverging) reasons.push(jsHeapEvaluation.decisionBasis);
    if (!sbrkEvaluation.boundedOrConverging) reasons.push(sbrkEvaluation.decisionBasis);
    decisionBasis = reasons.join(' | ');
  } else {
    boundedOrConverging = true;
    classification = jsHeapEvaluation.classification;
    decisionBasis = `${jsHeapEvaluation.decisionBasis} | ${sbrkEvaluation.decisionBasis}`;
  }

  return {
    valid: true,
    mode,
    checkpointCount: checkpoints.length,
    roundAxisSource: mustHaveObserved ? 'observedRound' : 'targetRound',
    sampleRounds,
    totalRoundSpan: jsHeapEvaluation.totalRoundSpan,
    deltaAfterGcFirstToLastMB: jsHeapEvaluation.deltaFirstToLastMB,
    overallSlopeMBPerRound: jsHeapEvaluation.overallSlopeMBPerRound,
    afterGcRangeMB: jsHeapEvaluation.rangeMB,
    stepDeltasAfterGcMB: jsHeapEvaluation.stepDeltasMB,
    segmentMetrics: jsHeapEvaluation.segmentMetrics,
    maxEarlierSlopeMBPerRound: jsHeapEvaluation.maxEarlierSlopeMBPerRound,
    tailSlopeMBPerRound: jsHeapEvaluation.tailSlopeMBPerRound,
    decelerationRatio: jsHeapEvaluation.decelerationRatio,
    sbrkDeltaFirstToLastMB: sbrkEvaluation.deltaFirstToLastMB,
    sbrkOverallSlopeMBPerRound: sbrkEvaluation.overallSlopeMBPerRound,
    sbrkTailSlopeMBPerRound: sbrkEvaluation.tailSlopeMBPerRound,
    sbrkClassification: sbrkEvaluation.classification,
    sbrkSegmentMetrics: sbrkEvaluation.segmentMetrics,
    jsHeapEvaluation,
    sbrkEvaluation,
    objectsFlat,
    cacheFlat,
    classification,
    decisionBasis,
    boundedOrConverging,
    rules: CONVERGENCE_RULES,
  };
}

module.exports = {
  DIAGNOSTIC_KIND,
  DIAGNOSTIC_MODE_METRICS,
  ENVIRONMENT_TO_DIAGNOSTIC_MODE,
  VERIFIER_MAX_EXPLAINED_NET_MB,
  CONVERGENCE_RULES,
  isSha256Hex,
  evaluateSeriesConvergence,
  evaluateDiagnosticCheckpoints,
};
