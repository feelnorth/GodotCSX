'use strict';

/**
 * STAGE1-017 Runner Hygiene Library (v2 — Strict Process Ownership Proof):
 *   1. Owned Chrome temporary profile lifecycle:
 *      - Creates owned temp dir with `.godotcsx-owned-temp.json` marker.
 *      - Records trusted child process creation identity (`pid`, `role`,
 *        `executableName`, `startTimeUtcMs`, `requiredCommandLineSubstrings`)
 *        at spawn time inside the marker.
 *      - BEFORE ANY process termination or deletion:
 *          (a) Verifies target is NOT a symlink/junction, canonically inside
 *              `baseTempDir`, and carries a valid `.godotcsx-owned-temp.json`
 *              matching `expectedOwnerRunId` and `realDirPath`.
 *          (b) Refuses raw/unregistered bare PIDs (NEVER terminates an
 *              unverified PID).
 *          (c) Verifies live OS process identity (executable name, process
 *              start time within ±3000 ms to defeat PID reuse, and run-specific
 *              command-line tokens) before calling `taskkill /F /T /PID`.
 *          (d) If ANY owned process is unverified, fails identity check, or
 *              survives termination/times out, refuses to delete the directory
 *              and reports `cleanupSucceeded: false` + `leftoverExists: true`.
 *      - NEVER sweeps temp directories by wildcard and NEVER touches unrelated
 *        processes, neighboring directories, or user browser profiles.
 *   2. Windows console code page snapshot & restore (supports PowerShell 7,
 *      Git Bash, and headless/no-console hosts; never modifies user or system
 *      registry settings).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');

const OWNED_TEMP_MARKER_FILE = '.godotcsx-owned-temp.json';
const OWNED_TEMP_MARKER_KIND = 'godotcsx-owned-temp-v1';
const START_TIME_TOLERANCE_MS = 3000;

function sleepSync(ms) {
  if (!(ms > 0)) return;
  const end = Date.now() + ms;
  const arr = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < end) {
    const rem = Math.min(250, end - Date.now());
    if (rem > 0) Atomics.wait(arr, 0, 0, rem);
  }
}

function normWinPath(p) {
  return process.platform === 'win32' ? String(p).toLowerCase() : String(p);
}

function normExeBase(name) {
  const b = path.basename(String(name || '')).toLowerCase();
  return b.endsWith('.exe') ? b.slice(0, -4) : b;
}

function isStrictChildPath(parentReal, childReal) {
  const p = normWinPath(parentReal.replace(/[\\/]+$/, ''));
  const c = normWinPath(childReal.replace(/[\\/]+$/, ''));
  if (p === c) return false;
  return c.startsWith(p + path.sep);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function defaultInspectLiveProcesses(pids) {
  const map = new Map();
  const unique = [...new Set((pids || []).filter(p => Number.isInteger(p) && p > 0))];
  if (unique.length === 0) return map;

  if (process.platform === 'win32') {
    const filter = unique.map(p => `ProcessId=${p}`).join(' OR ');
    const psScript = [
      `try {`,
      `  $items = @(Get-CimInstance Win32_Process -Filter '${filter}' -ErrorAction Stop | ForEach-Object {`,
      `    $ms = $null;`,
      `    if ($_.CreationDate) { $ms = [DateTimeOffset]::new($_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds() }`,
      `    [pscustomobject]@{ pid = [int]$_.ProcessId; name = [string]$_.Name; executablePath = [string]$_.ExecutablePath; commandLine = [string]$_.CommandLine; startTimeUtcMs = $ms }`,
      `  });`,
      `  ConvertTo-Json -InputObject $items -Compress -Depth 4`,
      `} catch { exit 1 }`,
    ].join(' ');
    const shellExe = fs.existsSync('C:\\Program Files\\PowerShell\\7\\pwsh.exe')
      ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
      : 'powershell.exe';
    const r = cp.spawnSync(shellExe, ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    if (r.status !== 0) {
      for (const p of unique) {
        map.set(p, { exists: isPidAlive(p), pid: p, inspectionFailed: true, reason: `cim_query_failed_exit_${r.status}` });
      }
      return map;
    }
    const trimmed = String(r.stdout || '').trim();
    if (!trimmed) {
      for (const p of unique) {
        if (isPidAlive(p)) {
          map.set(p, { exists: true, pid: p, inspectionFailed: true, reason: 'cim_empty_stdout_alive_process' });
        } else {
          map.set(p, { exists: false, pid: p });
        }
      }
      return map;
    }
    try {
      const parsed = JSON.parse(trimmed);
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of arr) {
        if (item && Number.isInteger(item.pid)) {
          map.set(item.pid, {
            exists: true,
            pid: item.pid,
            name: item.name || '',
            executablePath: item.executablePath || '',
            commandLine: item.commandLine || '',
            startTimeUtcMs: typeof item.startTimeUtcMs === 'number' && Number.isFinite(item.startTimeUtcMs)
              ? item.startTimeUtcMs
              : null,
          });
        }
      }
    } catch {
      for (const p of unique) {
        map.set(p, { exists: isPidAlive(p), pid: p, inspectionFailed: true, reason: 'cim_json_parse_failed' });
      }
      return map;
    }
    for (const p of unique) {
      if (!map.has(p)) {
        // Never treat a missing CIM row as "exited" unless OS liveness check also confirms ESRCH!
        if (isPidAlive(p)) {
          map.set(p, { exists: true, pid: p, inspectionFailed: true, reason: 'cim_missing_alive_process' });
        } else {
          map.set(p, { exists: false, pid: p });
        }
      }
    }
    return map;
  }

  // POSIX fallback
  for (const p of unique) {
    if (!isPidAlive(p)) {
      map.set(p, { exists: false, pid: p });
      continue;
    }
    const r = cp.spawnSync('ps', ['-o', 'pid=,lstart=,comm=,args=', '-p', String(p)], {
      encoding: 'utf8',
      timeout: 5000,
    });
    if (r.status !== 0 || !r.stdout || !r.stdout.trim()) {
      if (isPidAlive(p)) {
        map.set(p, { exists: true, pid: p, inspectionFailed: true, reason: 'ps_missing_alive_process' });
      } else {
        map.set(p, { exists: false, pid: p });
      }
      continue;
    }
    const line = r.stdout.trim();
    const m = line.match(/^(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\S+)\s+(.*)$/);
    if (!m) {
      map.set(p, { exists: true, pid: p, inspectionFailed: true, reason: 'ps_parse_failed' });
      continue;
    }
    map.set(p, {
      exists: true,
      pid: p,
      name: m[3],
      executablePath: m[3],
      commandLine: m[4],
      startTimeUtcMs: Date.parse(m[2]),
    });
  }
  return map;
}

function inspectSingleProcess(pid, inspectProcessFn) {
  if (typeof inspectProcessFn === 'function') {
    const res = inspectProcessFn(pid);
    if (!res) return { exists: false, pid };
    return res;
  }
  const map = defaultInspectLiveProcesses([pid]);
  return map.get(pid) || { exists: false, pid };
}

function verifyOwnedTempDirOwnership({ dirPath, expectedOwnerRunId, baseTempDir = os.tmpdir() }) {
  if (!dirPath || typeof dirPath !== 'string') {
    return { ok: false, refusedReason: 'missing_dir_path' };
  }
  if (!expectedOwnerRunId || typeof expectedOwnerRunId !== 'string') {
    return { ok: false, refusedReason: 'missing_expected_owner_run_id' };
  }
  const absTarget = path.resolve(dirPath);
  if (!fs.existsSync(absTarget)) {
    return { ok: false, notFound: true, refusedReason: 'directory_not_found', absTarget };
  }
  let lstat;
  try {
    lstat = fs.lstatSync(absTarget);
  } catch (err) {
    return { ok: false, refusedReason: `lstat_failed:${err.message}`, absTarget };
  }
  if (lstat.isSymbolicLink()) {
    return { ok: false, refusedReason: 'target_is_symlink_or_junction', absTarget };
  }
  if (!lstat.isDirectory()) {
    return { ok: false, refusedReason: 'target_is_not_directory', absTarget };
  }

  const realBase = fs.realpathSync.native(path.resolve(baseTempDir));
  const realTarget = fs.realpathSync.native(absTarget);
  if (!isStrictChildPath(realBase, realTarget)) {
    return { ok: false, refusedReason: `outside_base_temp_dir:${realTarget}`, absTarget, realTarget };
  }

  const markerPath = path.join(realTarget, OWNED_TEMP_MARKER_FILE);
  if (!fs.existsSync(markerPath)) {
    return { ok: false, refusedReason: 'missing_ownership_marker', absTarget, realTarget };
  }
  try {
    if (fs.lstatSync(markerPath).isSymbolicLink()) {
      return { ok: false, refusedReason: 'ownership_marker_is_symlink', absTarget, realTarget };
    }
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (marker.kind !== OWNED_TEMP_MARKER_KIND) {
      return { ok: false, refusedReason: `invalid_marker_kind:${marker.kind}`, absTarget, realTarget };
    }
    if (marker.ownerRunId !== expectedOwnerRunId) {
      return { ok: false, refusedReason: 'owner_run_id_mismatch', absTarget, realTarget };
    }
    if (!marker.realDirPath || normWinPath(marker.realDirPath) !== normWinPath(realTarget)) {
      return { ok: false, refusedReason: 'marker_realpath_mismatch', absTarget, realTarget };
    }
    return { ok: true, absTarget, realTarget, markerPath, marker };
  } catch (err) {
    return { ok: false, refusedReason: `invalid_ownership_marker:${err.message}`, absTarget, realTarget };
  }
}

function createOwnedTempDir({
  prefix = 'godotcsx-017-',
  ownerRunId = crypto.randomUUID(),
  purpose = 'chrome-profile',
  baseTempDir = os.tmpdir(),
} = {}) {
  const resolvedBase = fs.realpathSync.native(path.resolve(baseTempDir));
  const dirPath = fs.mkdtempSync(path.join(resolvedBase, prefix));
  const realDirPath = fs.realpathSync.native(dirPath);
  const marker = {
    kind: OWNED_TEMP_MARKER_KIND,
    ownerRunId,
    purpose,
    createdByPid: process.pid,
    createdAt: new Date().toISOString(),
    realDirPath,
    ownedProcesses: [],
  };
  const markerPath = path.join(realDirPath, OWNED_TEMP_MARKER_FILE);
  fs.writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  return { dirPath: realDirPath, markerPath, marker };
}

/**
 * Record a trusted child process creation entry into `.godotcsx-owned-temp.json`.
 * Captures PID, expected executable name, start time (UTC ms), and mandatory
 * run-specific command-line tokens so cleanup can prove live OS ownership and
 * defeat PID reuse before terminating anything.
 */
function registerOwnedProcess({
  dirPath,
  expectedOwnerRunId,
  baseTempDir = os.tmpdir(),
  pid,
  role = 'child',
  executableName,
  requiredCommandLineSubstrings = [],
  startTimeUtcMs = null,
  inspectProcess = null,
} = {}) {
  const check = verifyOwnedTempDirOwnership({ dirPath, expectedOwnerRunId, baseTempDir });
  if (!check.ok) {
    throw new Error(`registerOwnedProcess refused (${check.refusedReason}): ${dirPath}`);
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`registerOwnedProcess requires positive integer pid, got: ${pid}`);
  }
  const tokens = (requiredCommandLineSubstrings || []).map(s => String(s || '')).filter(Boolean);
  if (tokens.length === 0) {
    throw new Error('registerOwnedProcess requires at least one run-specific command-line token');
  }

  let resolvedExe = executableName ? String(executableName) : '';
  let resolvedStartMs = (typeof startTimeUtcMs === 'number' && Number.isFinite(startTimeUtcMs) && startTimeUtcMs > 0)
    ? startTimeUtcMs
    : null;

  if (!resolvedExe || resolvedStartMs === null) {
    const live = inspectSingleProcess(pid, inspectProcess);
    if (live && live.exists && !live.inspectionFailed) {
      if (!resolvedExe) resolvedExe = live.name || live.executablePath || '';
      if (resolvedStartMs === null && typeof live.startTimeUtcMs === 'number') {
        resolvedStartMs = live.startTimeUtcMs;
      }
    }
  }
  if (!resolvedExe) {
    throw new Error(`registerOwnedProcess could not determine executableName for pid ${pid}`);
  }
  if (resolvedStartMs === null) {
    // Fallback to current time if process exited before inspection; live check will see it already exited.
    resolvedStartMs = Date.now();
  }

  const record = {
    pid,
    role: String(role),
    executableName: resolvedExe,
    startTimeUtcMs: resolvedStartMs,
    requiredCommandLineSubstrings: tokens,
    registeredAt: new Date().toISOString(),
    registeredByPid: process.pid,
  };
  const marker = check.marker;
  if (!Array.isArray(marker.ownedProcesses)) marker.ownedProcesses = [];
  // Replace any prior entry for same pid+role, else append
  const idx = marker.ownedProcesses.findIndex(p => p && p.pid === pid && p.role === record.role);
  if (idx >= 0) marker.ownedProcesses[idx] = record;
  else marker.ownedProcesses.push(record);
  fs.writeFileSync(check.markerPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  return record;
}

function validateTrustedProcessRecordShape(rec) {
  if (!rec || typeof rec !== 'object') return 'invalid_process_record';
  if (!Number.isInteger(rec.pid) || rec.pid <= 0) return 'invalid_pid';
  if (typeof rec.executableName !== 'string' || !rec.executableName.trim()) return 'missing_executable_name';
  if (typeof rec.startTimeUtcMs !== 'number' || !Number.isFinite(rec.startTimeUtcMs) || rec.startTimeUtcMs <= 0) {
    return 'missing_start_time';
  }
  if (!Array.isArray(rec.requiredCommandLineSubstrings) || rec.requiredCommandLineSubstrings.length === 0) {
    return 'missing_required_cmdline_tokens';
  }
  if (!rec.requiredCommandLineSubstrings.every(t => typeof t === 'string' && t.length > 0)) {
    return 'invalid_required_cmdline_tokens';
  }
  return null;
}

function verifyLiveProcessMatchesRecord(record, liveInfo) {
  const shapeErr = validateTrustedProcessRecordShape(record);
  if (shapeErr) return { matched: false, status: 'invalid_record', reason: shapeErr };
  if (liveInfo && liveInfo.inspectionFailed) {
    return { matched: false, status: 'inspection_failed', reason: liveInfo.reason || 'process_inspection_failed' };
  }
  if (!liveInfo || !liveInfo.exists) {
    return { matched: true, status: 'already_exited', reason: null };
  }
  if (liveInfo.pid !== record.pid) {
    return { matched: false, status: 'mismatch', reason: 'pid_mismatch' };
  }
  const expectedBase = normExeBase(record.executableName);
  const actualBase = normExeBase(liveInfo.name || liveInfo.executablePath || '');
  if (!actualBase || actualBase !== expectedBase) {
    return {
      matched: false,
      status: 'mismatch',
      reason: `executable_mismatch:expected_${expectedBase}_got_${actualBase || 'empty'}`,
    };
  }
  if (typeof liveInfo.startTimeUtcMs !== 'number' || !Number.isFinite(liveInfo.startTimeUtcMs)) {
    return { matched: false, status: 'mismatch', reason: 'live_start_time_unavailable' };
  }
  const timeDiff = Math.abs(liveInfo.startTimeUtcMs - record.startTimeUtcMs);
  if (timeDiff > START_TIME_TOLERANCE_MS) {
    return {
      matched: false,
      status: 'mismatch',
      reason: `pid_reused_start_time_diff_${Math.round(timeDiff)}ms`,
    };
  }
  const cmd = normWinPath(liveInfo.commandLine || '');
  for (const token of record.requiredCommandLineSubstrings) {
    if (!cmd.includes(normWinPath(token))) {
      return {
        matched: false,
        status: 'mismatch',
        reason: `cmdline_missing_token:${token}`,
      };
    }
  }
  return { matched: true, status: 'verified', reason: null };
}

function terminateVerifiedOwnedProcess(record, { waitMs = 10000, inspectProcess = null } = {}) {
  const markerRegistered = record?.markerRegistered !== false;
  const registrationFallback = Boolean(record?.registrationFallback);
  const shapeErr = validateTrustedProcessRecordShape(record);
  if (shapeErr) {
    return {
      pid: record?.pid ?? null,
      role: record?.role ?? null,
      markerRegistered,
      registrationFallback,
      attempted: false,
      alreadyExited: false,
      verified: false,
      terminated: false,
      stillAlive: null,
      timedOut: false,
      refusedReason: shapeErr,
      error: null,
    };
  }
  const pid = record.pid;
  const liveBefore = inspectSingleProcess(pid, inspectProcess);
  const identity = verifyLiveProcessMatchesRecord(record, liveBefore);
  if (identity.status === 'already_exited') {
    return {
      pid,
      role: record.role || null,
      markerRegistered,
      registrationFallback,
      attempted: false,
      alreadyExited: true,
      verified: true,
      terminated: true,
      stillAlive: false,
      timedOut: false,
      refusedReason: null,
      error: null,
    };
  }
  if (!identity.matched) {
    return {
      pid,
      role: record.role || null,
      markerRegistered,
      registrationFallback,
      attempted: false,
      alreadyExited: false,
      verified: false,
      terminated: false,
      stillAlive: liveBefore?.exists ?? true,
      timedOut: false,
      refusedReason: identity.reason,
      error: null,
    };
  }

  let killMethod = 'process.kill';
  let killError = null;
  let killExitCode = null;
  try {
    if (process.platform === 'win32') {
      killMethod = 'taskkill /F /T /PID';
      const r = cp.spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 10000,
      });
      killExitCode = r.status;
      if (r.error) killError = r.error.message;
      // Windows `taskkill /F /T` returns exit 128 when a child process exits mid-tree-walk,
      // which can abort before terminating the still-running parent. If live CIM re-verifies
      // the EXACT same owned process is still alive, retry direct verified termination.
      if (killExitCode === 128) {
        const midCheck = inspectSingleProcess(pid, inspectProcess);
        const midVerify = verifyLiveProcessMatchesRecord(record, midCheck);
        if (midVerify.status === 'verified') {
          const r2 = cp.spawnSync('taskkill', ['/F', '/PID', String(pid)], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 10000,
          });
          killExitCode = r2.status;
          if (r2.error) killError = r2.error.message;
        }
      }
    } else {
      process.kill(pid, 'SIGKILL');
      killExitCode = 0;
    }
  } catch (err) {
    killError = err.message;
  }

  // Wait until the SAME process exits (also safely recognizes if the PID disappeared or was reused by another process).
  // NEVER treat an inspection failure (e.g. CIM returning empty while OS liveness probe says alive) as exited!
  const deadline = Date.now() + waitMs;
  let stillSameProcessAlive = true;
  let postKillInspectionReason = null;
  while (Date.now() < deadline) {
    const check = inspectSingleProcess(pid, inspectProcess);
    if (check && check.inspectionFailed) {
      postKillInspectionReason = check.reason || 'post_kill_inspection_failed';
      sleepSync(100);
      continue;
    }
    if (!check || !check.exists) {
      stillSameProcessAlive = false;
      postKillInspectionReason = null;
      break;
    }
    const reVerify = verifyLiveProcessMatchesRecord(record, check);
    if (reVerify.status === 'inspection_failed') {
      postKillInspectionReason = reVerify.reason || 'post_kill_inspection_failed';
      sleepSync(100);
      continue;
    }
    if (reVerify.status === 'already_exited' || reVerify.status === 'mismatch') {
      // Original process exited (or OS reused the PID for an unrelated process); stop immediately.
      stillSameProcessAlive = false;
      postKillInspectionReason = null;
      break;
    }
    postKillInspectionReason = null;
    sleepSync(100);
  }
  if (stillSameProcessAlive) {
    const finalCheck = inspectSingleProcess(pid, inspectProcess);
    if (finalCheck && finalCheck.inspectionFailed) {
      postKillInspectionReason = finalCheck.reason || 'post_kill_inspection_failed';
    } else if (!finalCheck || !finalCheck.exists) {
      stillSameProcessAlive = false;
      postKillInspectionReason = null;
    } else {
      const finalVerify = verifyLiveProcessMatchesRecord(record, finalCheck);
      if (finalVerify.status === 'inspection_failed') {
        postKillInspectionReason = finalVerify.reason || 'post_kill_inspection_failed';
      } else if (finalVerify.status === 'already_exited' || finalVerify.status === 'mismatch') {
        stillSameProcessAlive = false;
        postKillInspectionReason = null;
      } else {
        postKillInspectionReason = null;
      }
    }
  }

  return {
    pid,
    role: record.role || null,
    markerRegistered,
    registrationFallback,
    attempted: true,
    alreadyExited: false,
    verified: true,
    killMethod,
    killExitCode,
    terminated: !stillSameProcessAlive,
    stillAlive: stillSameProcessAlive,
    timedOut: stillSameProcessAlive,
    postKillInspectionFailed: Boolean(stillSameProcessAlive && postKillInspectionReason),
    refusedReason: stillSameProcessAlive ? (postKillInspectionReason || 'owned_process_still_alive') : null,
    error: killError,
  };
}

/**
 * Backward-compatible helper that ONLY terminates when given a verified trusted
 * process record (NEVER accepts a bare unverified PID integer).
 */
function terminateOwnedProcessTree(recordOrPid, opts = {}) {
  if (typeof recordOrPid === 'number' || !recordOrPid || typeof recordOrPid !== 'object') {
    return {
      pid: typeof recordOrPid === 'number' ? recordOrPid : null,
      attempted: false,
      verified: false,
      terminated: false,
      stillAlive: null,
      refusedReason: 'unverified_bare_pid_refused',
      error: null,
    };
  }
  return terminateVerifiedOwnedProcess(recordOrPid, opts);
}

/**
 * Safely remove ONLY a directory proven to:
 *   1. Not be a symlink / reparse point itself,
 *   2. Resolve inside canonical `baseTempDir`,
 *   3. Carry `.godotcsx-owned-temp.json` with matching `kind`, `ownerRunId`,
 *      and `realDirPath`,
 *   4. Have ZERO unverified PIDs passed by caller and ZERO surviving owned
 *      processes after identity-verified termination.
 */
function removeOwnedTempDir({
  dirPath,
  expectedOwnerRunId,
  baseTempDir = os.tmpdir(),
  ownedPids = [],
  ownedProcesses = [],
  fallbackOwnedProcesses = [],
  maxAttempts = 8,
  retryDelayMs = 250,
  processWaitMs = 10000,
  inspectProcess = null,
} = {}) {
  const audit = {
    dirPath: dirPath ? path.resolve(dirPath) : null,
    expectedOwnerRunId: expectedOwnerRunId || null,
    ownershipVerified: false,
    processTermination: [],
    unverifiedPidCount: 0,
    survivingProcessCount: 0,
    removed: false,
    cleanupSucceeded: false,
    attempts: 0,
    leftoverExists: false,
    refusedReason: null,
    error: null,
  };

  // STEP 1: Verify directory & marker ownership BEFORE touching ANY process!
  const own = verifyOwnedTempDirOwnership({ dirPath, expectedOwnerRunId, baseTempDir });
  if (own.notFound) {
    if ((ownedPids && ownedPids.length > 0) || (ownedProcesses && ownedProcesses.length > 0) || (fallbackOwnedProcesses && fallbackOwnedProcesses.length > 0)) {
      audit.refusedReason = 'missing_directory_cannot_verify_owned_processes';
      audit.unverifiedPidCount = (ownedPids?.length || 0) + (ownedProcesses?.length || 0) + (fallbackOwnedProcesses?.length || 0);
      return audit;
    }
    audit.removed = true;
    audit.cleanupSucceeded = true;
    audit.leftoverExists = false;
    return audit;
  }
  if (!own.ok) {
    audit.refusedReason = own.refusedReason;
    audit.leftoverExists = dirPath ? fs.existsSync(path.resolve(dirPath)) : false;
    return audit;
  }

  audit.ownershipVerified = true;
  const realTarget = own.realTarget;
  const trustedRecords = Array.isArray(own.marker.ownedProcesses) ? own.marker.ownedProcesses : [];
  const trustedByPid = new Map();
  for (const rec of trustedRecords) {
    if (rec && Number.isInteger(rec.pid)) {
      trustedByPid.set(rec.pid, { ...rec, markerRegistered: true, registrationFallback: false });
    }
  }

  // STEP 2: Verify caller-supplied PIDs / process records strictly against trusted marker records,
  // and merge creation-time fallback records retained in memory by the spawner across registration failures.
  const pidsToTerminate = new Map();
  for (const [pid, rec] of trustedByPid.entries()) {
    pidsToTerminate.set(pid, rec);
  }

  for (const fbRec of (fallbackOwnedProcesses || [])) {
    const shapeErr = validateTrustedProcessRecordShape(fbRec);
    if (shapeErr) {
      audit.unverifiedPidCount++;
      audit.processTermination.push({
        pid: fbRec?.pid ?? null,
        role: fbRec?.role ?? 'fallback_unverified',
        markerRegistered: false,
        registrationFallback: true,
        attempted: false,
        alreadyExited: false,
        verified: false,
        terminated: false,
        stillAlive: null,
        timedOut: false,
        refusedReason: `invalid_fallback_process_record:${shapeErr}`,
        error: null,
      });
      continue;
    }
    const existing = trustedByPid.get(fbRec.pid);
    if (
      existing
      && normExeBase(existing.executableName) === normExeBase(fbRec.executableName)
      && Math.abs(existing.startTimeUtcMs - fbRec.startTimeUtcMs) <= START_TIME_TOLERANCE_MS
    ) {
      continue; // Already persisted in marker
    }
    pidsToTerminate.set(fbRec.pid, {
      pid: fbRec.pid,
      role: String(fbRec.role || 'child'),
      executableName: String(fbRec.executableName),
      startTimeUtcMs: fbRec.startTimeUtcMs,
      requiredCommandLineSubstrings: [...fbRec.requiredCommandLineSubstrings],
      markerRegistered: false,
      registrationFallback: true,
    });
  }

  for (const rawPid of (ownedPids || [])) {
    if (!Number.isInteger(rawPid) || rawPid <= 0) continue;
    if (!trustedByPid.has(rawPid)) {
      audit.unverifiedPidCount++;
      audit.processTermination.push({
        pid: rawPid,
        role: 'caller_unverified',
        markerRegistered: false,
        registrationFallback: false,
        attempted: false,
        alreadyExited: false,
        verified: false,
        terminated: false,
        stillAlive: null,
        timedOut: false,
        refusedReason: 'unverified_pid_no_creation_record',
        error: null,
      });
    }
  }

  for (const callerRec of (ownedProcesses || [])) {
    if (!callerRec || typeof callerRec !== 'object' || !Number.isInteger(callerRec.pid)) {
      audit.unverifiedPidCount++;
      audit.processTermination.push({
        pid: callerRec?.pid ?? null,
        role: callerRec?.role ?? 'caller_unverified',
        markerRegistered: false,
        registrationFallback: false,
        attempted: false,
        alreadyExited: false,
        verified: false,
        terminated: false,
        stillAlive: null,
        timedOut: false,
        refusedReason: 'invalid_caller_process_record',
        error: null,
      });
      continue;
    }
    const trusted = trustedByPid.get(callerRec.pid);
    if (!trusted || trusted.startTimeUtcMs !== callerRec.startTimeUtcMs || normExeBase(trusted.executableName) !== normExeBase(callerRec.executableName)) {
      audit.unverifiedPidCount++;
      audit.processTermination.push({
        pid: callerRec.pid,
        role: callerRec.role || 'caller_unverified',
        markerRegistered: false,
        registrationFallback: false,
        attempted: false,
        alreadyExited: false,
        verified: false,
        terminated: false,
        stillAlive: null,
        timedOut: false,
        refusedReason: 'caller_process_record_not_in_marker',
        error: null,
      });
    }
  }

  // Never terminate or delete if caller passed any unverified PID!
  if (audit.unverifiedPidCount > 0) {
    audit.refusedReason = 'unverified_owned_pid';
    audit.removed = false;
    audit.cleanupSucceeded = false;
    audit.leftoverExists = fs.existsSync(realTarget);
    return audit;
  }

  // Batch-inspect all trusted PIDs once if using default OS inspector for speed
  let preInspectMap = null;
  const effectiveInspector = typeof inspectProcess === 'function'
    ? inspectProcess
    : (pid) => {
        if (preInspectMap && preInspectMap.has(pid)) {
          const v = preInspectMap.get(pid);
          preInspectMap.delete(pid); // use cached only for initial check; subsequent polls query live!
          return v;
        }
        return defaultInspectLiveProcesses([pid]).get(pid) || { exists: false, pid };
      };
  if (typeof inspectProcess !== 'function' && pidsToTerminate.size > 0) {
    preInspectMap = defaultInspectLiveProcesses([...pidsToTerminate.keys()]);
  }

  for (const rec of pidsToTerminate.values()) {
    const termRes = terminateVerifiedOwnedProcess(rec, {
      waitMs: processWaitMs,
      inspectProcess: effectiveInspector,
    });
    audit.processTermination.push(termRes);
    if (!termRes.verified) {
      audit.unverifiedPidCount++;
    }
    if (termRes.stillAlive || !termRes.terminated) {
      audit.survivingProcessCount++;
    }
  }

  // Refuse directory deletion & refuse success if ANY process failed verification or survived!
  if (audit.unverifiedPidCount > 0 || audit.survivingProcessCount > 0) {
    const postKillInspFail = audit.processTermination.find(t => t && t.postKillInspectionFailed);
    audit.refusedReason = audit.unverifiedPidCount > 0
      ? 'process_identity_mismatch_or_pid_reused'
      : (postKillInspFail ? `post_kill_inspection_failed:${postKillInspFail.refusedReason}` : 'owned_process_still_alive');
    audit.removed = false;
    audit.cleanupSucceeded = false;
    audit.leftoverExists = fs.existsSync(realTarget);
    audit.error = audit.refusedReason;
    return audit;
  }

  // STEP 3: Detach nested symlinks/junctions safely without touching their targets
  function unlinkNestedLinks(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) {
        try {
          if (process.platform === 'win32') {
            try { fs.unlinkSync(full); } catch { fs.rmdirSync(full); }
          } else {
            fs.unlinkSync(full);
          }
        } catch {}
      } else if (st.isDirectory()) {
        unlinkNestedLinks(full);
      }
    }
  }

  // STEP 4: Bounded retry deletion
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    audit.attempts = attempt;
    try {
      unlinkNestedLinks(realTarget);
      fs.rmSync(realTarget, { recursive: true, force: true });
      if (!fs.existsSync(realTarget)) {
        audit.removed = true;
        audit.leftoverExists = false;
        audit.cleanupSucceeded = true;
        audit.error = null;
        return audit;
      }
    } catch (err) {
      lastErr = err.message;
    }
    if (attempt < maxAttempts) {
      sleepSync(retryDelayMs * Math.min(3, attempt));
    }
  }

  audit.leftoverExists = fs.existsSync(realTarget);
  audit.removed = !audit.leftoverExists;
  audit.cleanupSucceeded = audit.removed && audit.survivingProcessCount === 0 && audit.unverifiedPidCount === 0;
  audit.error = audit.cleanupSucceeded ? null : (lastErr || 'directory_still_exists_after_retries');
  return audit;
}

/**
 * Windows Console Code Page capture & restore helpers.
 * Uses `chcp` in-process (when attached to a console) and never mutates registry
 * or system-wide settings. Gracefully handles no-console / non-Windows hosts.
 */
function parseChcpCodePage(text) {
  const m = String(text || '').match(/:\s*(\d+)\b/);
  return m ? Number(m[1]) : null;
}

function captureConsoleCodePage() {
  if (process.platform !== 'win32') {
    return { platform: process.platform, hasConsole: false, codePage: null, method: 'non-win32' };
  }
  const r = cp.spawnSync('cmd.exe', ['/d', '/c', 'chcp'], {
    encoding: 'utf8',
    windowsHide: false,
    timeout: 5000,
  });
  const combined = `${r.stdout || ''}\n${r.stderr || ''}`;
  const codePage = parseChcpCodePage(combined);
  if (r.status !== 0 || !codePage || codePage <= 0) {
    return {
      platform: 'win32',
      hasConsole: false,
      codePage: null,
      method: 'chcp',
      note: 'No interactive Windows console code page attached or chcp returned no code page',
    };
  }
  return {
    platform: 'win32',
    hasConsole: true,
    codePage,
    method: 'chcp',
  };
}

function restoreConsoleCodePage(snapshot) {
  if (!snapshot || snapshot.platform !== 'win32' || !snapshot.hasConsole || !snapshot.codePage) {
    return { attempted: false, restored: false, reason: 'no_console_or_non_win32', afterCodePage: null };
  }
  const current = captureConsoleCodePage();
  if (current.hasConsole && current.codePage === snapshot.codePage) {
    return {
      attempted: false,
      alreadyMatched: true,
      targetCodePage: snapshot.codePage,
      exitCode: 0,
      afterCodePage: current.codePage,
      restored: true,
    };
  }
  const r = cp.spawnSync('cmd.exe', ['/d', '/c', `chcp ${snapshot.codePage} >nul`], {
    encoding: 'utf8',
    windowsHide: false,
    timeout: 5000,
  });
  const after = captureConsoleCodePage();
  return {
    attempted: true,
    alreadyMatched: false,
    targetCodePage: snapshot.codePage,
    exitCode: r.status,
    afterCodePage: after.codePage,
    restored: after.hasConsole && after.codePage === snapshot.codePage,
  };
}

/**
 * In-memory creation-time process tracker for spawners (e.g. diagnose-desktop-js-heap.mjs).
 * Captures trusted identity + live ChildProcess handle BEFORE attempting marker registration,
 * so marker registration failures or partial registrations never drop ownership tracking or
 * falsely report cleanupSucceeded=true while a spawned child is still alive.
 */
function createOwnedProcessTracker({
  dirPath,
  expectedOwnerRunId,
  baseTempDir = os.tmpdir(),
  registerFn = registerOwnedProcess,
  removeFn = removeOwnedTempDir,
  inspectProcess = null,
} = {}) {
  const entries = [];
  return {
    entries,
    trackAndRegister({
      child = null,
      pid = child?.pid,
      role = 'child',
      executableName,
      requiredCommandLineSubstrings = [],
      startTimeUtcMs = null,
    } = {}) {
      const resolvedPid = Number.isInteger(pid) ? pid : (child && Number.isInteger(child.pid) ? child.pid : null);
      if (!resolvedPid || resolvedPid <= 0) {
        throw new Error(`trackAndRegister requires positive integer pid for role=${role}`);
      }
      let capturedStartMs = (typeof startTimeUtcMs === 'number' && Number.isFinite(startTimeUtcMs) && startTimeUtcMs > 0)
        ? startTimeUtcMs
        : null;
      let resolvedExe = String(executableName || '');
      if (capturedStartMs === null || !resolvedExe) {
        const liveAtSpawn = inspectSingleProcess(resolvedPid, inspectProcess);
        if (liveAtSpawn && liveAtSpawn.exists && !liveAtSpawn.inspectionFailed) {
          if (capturedStartMs === null && typeof liveAtSpawn.startTimeUtcMs === 'number' && Number.isFinite(liveAtSpawn.startTimeUtcMs)) {
            capturedStartMs = liveAtSpawn.startTimeUtcMs;
          }
          if (!resolvedExe) {
            resolvedExe = liveAtSpawn.name || liveAtSpawn.executablePath || '';
          }
        }
      }
      if (capturedStartMs === null) {
        capturedStartMs = Date.now();
      }
      const entry = {
        pid: resolvedPid,
        role: String(role),
        executableName: resolvedExe,
        startTimeUtcMs: capturedStartMs,
        requiredCommandLineSubstrings: (requiredCommandLineSubstrings || []).map(s => String(s || '')).filter(Boolean),
        child: child || null,
        markerRegistered: false,
        registrationFailed: false,
        registrationError: null,
      };
      // Retain trusted creation record BEFORE marker write so failures/partial writes stay tracked!
      entries.push(entry);
      try {
        const regRec = registerFn({
          dirPath,
          expectedOwnerRunId,
          baseTempDir,
          pid: entry.pid,
          role: entry.role,
          executableName: entry.executableName,
          requiredCommandLineSubstrings: entry.requiredCommandLineSubstrings,
          startTimeUtcMs: entry.startTimeUtcMs,
          inspectProcess,
        });
        if (regRec && typeof regRec.startTimeUtcMs === 'number' && Number.isFinite(regRec.startTimeUtcMs)) {
          entry.startTimeUtcMs = regRec.startTimeUtcMs;
        }
        if (regRec && regRec.executableName) {
          entry.executableName = regRec.executableName;
        }
        entry.markerRegistered = true;
        return regRec;
      } catch (err) {
        entry.registrationFailed = true;
        entry.registrationError = err?.message || String(err);
        throw err;
      }
    },
    cleanup({ maxAttempts = 8, retryDelayMs = 250, processWaitMs = 10000 } = {}) {
      const fallbackOwnedProcesses = entries.map(e => ({
        pid: e.pid,
        role: e.role,
        executableName: e.executableName,
        startTimeUtcMs: e.startTimeUtcMs,
        requiredCommandLineSubstrings: [...e.requiredCommandLineSubstrings],
      }));
      const audit = removeFn({
        dirPath,
        expectedOwnerRunId,
        baseTempDir,
        fallbackOwnedProcesses,
        maxAttempts,
        retryDelayMs,
        processWaitMs,
        inspectProcess,
      });
      // Cross-check live ChildProcess handles: NEVER report cleanupSucceeded=true if any held child handle is still alive!
      for (const e of entries) {
        if (!e.child) continue;
        const handleAlive = e.child.exitCode === null && e.child.signalCode === null && isPidAlive(e.pid);
        if (handleAlive) {
          const existingTerm = (audit.processTermination || []).find(t => t && t.pid === e.pid);
          if (!existingTerm) {
            audit.processTermination = Array.isArray(audit.processTermination) ? audit.processTermination : [];
            audit.processTermination.push({
              pid: e.pid,
              role: e.role,
              markerRegistered: e.markerRegistered,
              registrationFallback: !e.markerRegistered,
              attempted: false,
              alreadyExited: false,
              verified: false,
              terminated: false,
              stillAlive: true,
              timedOut: false,
              refusedReason: 'held_child_handle_still_alive',
              error: e.registrationError || null,
            });
            audit.survivingProcessCount = (audit.survivingProcessCount || 0) + 1;
          } else if (!existingTerm.stillAlive) {
            existingTerm.stillAlive = true;
            existingTerm.terminated = false;
            existingTerm.refusedReason = existingTerm.refusedReason || 'held_child_handle_still_alive';
            audit.survivingProcessCount = (audit.survivingProcessCount || 0) + 1;
          }
          audit.cleanupSucceeded = false;
          audit.refusedReason = audit.refusedReason || 'held_child_handle_still_alive';
          audit.error = audit.error || 'held_child_handle_still_alive';
        }
      }
      return audit;
    },
  };
}

if (require.main === module) {
  const cmd = process.argv[2];
  const readOpt = (name, def = null) => {
    const idx = process.argv.indexOf(name);
    return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : def;
  };
  const readMultiOpt = (name) => {
    const out = [];
    for (let i = 0; i < process.argv.length - 1; i++) {
      if (process.argv[i] === name) out.push(process.argv[i + 1]);
    }
    return out;
  };
  if (cmd === 'create-temp') {
    const res = createOwnedTempDir({
      prefix: readOpt('--prefix', 'godotcsx-017-'),
      ownerRunId: readOpt('--owner-run-id', crypto.randomUUID()),
      purpose: readOpt('--purpose', 'chrome-profile'),
      baseTempDir: readOpt('--base-temp-dir', os.tmpdir()),
    });
    console.log(JSON.stringify(res));
  } else if (cmd === 'register-proc') {
    const startMsRaw = readOpt('--start-time-ms', null);
    const res = registerOwnedProcess({
      dirPath: readOpt('--dir'),
      expectedOwnerRunId: readOpt('--owner-run-id'),
      baseTempDir: readOpt('--base-temp-dir', os.tmpdir()),
      pid: Number(readOpt('--pid', '0')),
      role: readOpt('--role', 'child'),
      executableName: readOpt('--exe', ''),
      requiredCommandLineSubstrings: readMultiOpt('--cmdline-token'),
      startTimeUtcMs: startMsRaw !== null ? Number(startMsRaw) : null,
    });
    console.log(JSON.stringify(res));
  } else if (cmd === 'cleanup-temp') {
    const pids = (readOpt('--pids', '') || '')
      .split(',')
      .map(s => Number(s.trim()))
      .filter(n => Number.isInteger(n) && n > 0);
    let fallbackOwnedProcesses = [];
    if (process.argv.includes('--fallback-processes-stdin')) {
      const stdinText = fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '').trim();
      if (stdinText) {
        try {
          const parsed = JSON.parse(stdinText);
          fallbackOwnedProcesses = Array.isArray(parsed) ? parsed : [parsed];
        } catch (err) {
          console.log(JSON.stringify({
            dirPath: readOpt('--dir') ? path.resolve(readOpt('--dir')) : null,
            expectedOwnerRunId: readOpt('--owner-run-id') || null,
            ownershipVerified: false,
            processTermination: [],
            unverifiedPidCount: 1,
            survivingProcessCount: 0,
            removed: false,
            cleanupSucceeded: false,
            attempts: 0,
            leftoverExists: readOpt('--dir') ? fs.existsSync(path.resolve(readOpt('--dir'))) : false,
            refusedReason: `invalid_fallback_processes_stdin:${err.message}`,
            error: `invalid_fallback_processes_stdin:${err.message}`,
          }));
          process.exitCode = 1;
          return;
        }
      }
    }
    const res = removeOwnedTempDir({
      dirPath: readOpt('--dir'),
      expectedOwnerRunId: readOpt('--owner-run-id'),
      baseTempDir: readOpt('--base-temp-dir', os.tmpdir()),
      ownedPids: pids,
      fallbackOwnedProcesses,
      maxAttempts: Number(readOpt('--max-attempts', '8')),
      retryDelayMs: Number(readOpt('--retry-delay-ms', '250')),
      processWaitMs: Number(readOpt('--process-wait-ms', '10000')),
    });
    console.log(JSON.stringify(res));
    if (!res.cleanupSucceeded) process.exitCode = 1;
  } else if (cmd === 'capture-cp') {
    console.log(JSON.stringify(captureConsoleCodePage()));
  } else if (cmd === 'restore-cp') {
    const cpVal = Number(readOpt('--code-page', '0'));
    const res = restoreConsoleCodePage({ platform: process.platform, hasConsole: cpVal > 0, codePage: cpVal || null });
    console.log(JSON.stringify(res));
  } else {
    console.error('Usage: node runner-hygiene-lib.cjs <create-temp|register-proc|cleanup-temp|capture-cp|restore-cp> ...');
    process.exit(2);
  }
}

module.exports = {
  OWNED_TEMP_MARKER_FILE,
  OWNED_TEMP_MARKER_KIND,
  START_TIME_TOLERANCE_MS,
  isPidAlive,
  createOwnedTempDir,
  registerOwnedProcess,
  createOwnedProcessTracker,
  verifyOwnedTempDirOwnership,
  verifyLiveProcessMatchesRecord,
  terminateVerifiedOwnedProcess,
  terminateOwnedProcessTree,
  removeOwnedTempDir,
  defaultInspectLiveProcesses,
  captureConsoleCodePage,
  restoreConsoleCodePage,
  isStrictChildPath,
};
