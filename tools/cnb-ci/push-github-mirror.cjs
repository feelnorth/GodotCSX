#!/usr/bin/env node
"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const https = require("node:https");
const path = require("node:path");

function resolveCnbRepoSlug() {
  if (process.env.CNB_REPO_SLUG && process.env.CNB_REPO_SLUG.trim()) {
    return process.env.CNB_REPO_SLUG.trim();
  }
  const remoteRes = spawnSync("git", ["config", "--get", "remote.origin.url"], { encoding: "utf8" });
  const remoteUrl = String(remoteRes.stdout || "").trim();
  const match = remoteUrl.match(/cnb\.cool[:/](.+?)(?:\.git)?$/i);
  if (match && match[1]) {
    return match[1];
  }
  return "godmud-2026/godmud/GodotCSX";
}

const TARGET_REPO = process.env.GITHUB_TARGET_REPO || "feelnorth/GodotCSX";
const ALLOWED_GITHUB_USER_ID = String(process.env.GITHUB_ALLOWED_USER_ID || "347823584").trim();
const TARGET_PUBLIC_URL = `https://github.com/${TARGET_REPO}.git`;
const CNB_REPO_SLUG = resolveCnbRepoSlug();
const BARE_MIRROR_DIR = path.resolve(process.cwd(), ".cnb-mirror-tmp.git");
const COMMIT_CHUNK_SIZE = Math.max(5, Number(process.env.GITHUB_MIRROR_CHUNK_SIZE || 25));

function getTrimmedToken() {
  const raw = process.env.GITHUB_TOKEN || "";
  return raw.trim().replace(/^["']|["']$/g, "");
}

function redactSecrets(text, secrets) {
  let out = String(text || "");
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("***");
    }
  }
  return out;
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runGitSafe(args, secretsToRedact = [], options = {}) {
  const quiet = Boolean(options.quiet);
  const res = spawnSync("git", ["-c", "safe.directory=*", "-c", "credential.helper=", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
    },
    maxBuffer: 64 * 1024 * 1024,
  });

  if (!quiet) {
    if (res.stdout) {
      process.stdout.write(redactSecrets(res.stdout, secretsToRedact));
    }
    if (res.stderr) {
      process.stderr.write(redactSecrets(res.stderr, secretsToRedact));
    }
  }

  return res;
}

function httpsGetOnce(options) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        ...options,
        method: "GET",
        timeout: 20000,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body,
          });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`HTTPS request to ${options.hostname}${options.path} timed out.`));
    });
    req.on("error", reject);
    req.end();
  });
}

async function httpsGetWithRetry(options, maxAttempts = 3) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const resp = await httpsGetOnce(options);
      if (resp.statusCode >= 500 && attempt < maxAttempts) {
        await sleepMs(2000 * attempt);
        continue;
      }
      return resp;
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        console.warn(`[mirror] Network error on attempt ${attempt}/${maxAttempts}: ${err.message}. Retrying...`);
        await sleepMs(2000 * attempt);
      }
    }
  }
  throw lastError || new Error("HTTPS request failed.");
}

async function checkGitHubRepoAccess(token) {
  const resp = await httpsGetWithRetry({
    hostname: "api.github.com",
    path: `/repos/${TARGET_REPO}`,
    headers: {
      "User-Agent": "godotcsx-cnb-mirror",
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
    },
  });

  if (resp.statusCode !== 200) {
    throw new Error(`GitHub REST API returned HTTP ${resp.statusCode} for ${TARGET_REPO}.`);
  }

  const json = JSON.parse(resp.body);
  if (!json.permissions || json.permissions.push !== true) {
    throw new Error(`GitHub REST API reports push permission is not enabled on ${TARGET_REPO}.`);
  }

  console.log(`[mirror] GitHub REST API verified repository ${TARGET_REPO}.`);
}

async function checkReceivePackWriteScope(token) {
  const basicAuth = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  const resp = await httpsGetWithRetry({
    hostname: "github.com",
    path: `/${TARGET_REPO}.git/info/refs?service=git-receive-pack`,
    headers: {
      "User-Agent": "git/2.39.5",
      Accept: "*/*",
      Authorization: `Basic ${basicAuth}`,
    },
  });

  if (resp.statusCode === 401) {
    throw new Error("GitHub git-receive-pack returned HTTP 401 (GITHUB_TOKEN is invalid or expired).");
  }
  if (resp.statusCode === 403) {
    throw new Error(
      `GitHub git-receive-pack returned HTTP 403 for ${TARGET_REPO}. ` +
        "GITHUB_TOKEN is missing write scope ('repo' for Classic PAT, or 'Contents: Read and write' for Fine-grained PAT).",
    );
  }
  if (resp.statusCode !== 200) {
    throw new Error(`GitHub git-receive-pack returned unexpected HTTP ${resp.statusCode}.`);
  }

  console.log(`[mirror] Verified git-receive-pack write scope (HTTP 200) on ${TARGET_PUBLIC_URL}`);
}

function cloneCleanBareFromCnb() {
  fs.rmSync(BARE_MIRROR_DIR, { recursive: true, force: true });

  const publicCnbUrl = `https://cnb.cool/${CNB_REPO_SLUG}.git`;
  let res = null;

  if (process.env.CNB_TOKEN && process.env.CNB_TOKEN.trim()) {
    const cnbToken = process.env.CNB_TOKEN.trim();
    const encodedCnbToken = encodeURIComponent(cnbToken);
    const authedCnbUrl = `https://cnb:${encodedCnbToken}@cnb.cool/${CNB_REPO_SLUG}.git`;
    console.log(`[mirror] Cloning clean bare repository from ${publicCnbUrl} (authenticated) ...`);
    res = runGitSafe(["clone", "--bare", authedCnbUrl, BARE_MIRROR_DIR], [cnbToken, encodedCnbToken]);
  }

  if (!res || res.status !== 0) {
    fs.rmSync(BARE_MIRROR_DIR, { recursive: true, force: true });
    console.log(`[mirror] Cloning clean bare repository from ${publicCnbUrl} ...`);
    res = runGitSafe(["clone", "--bare", publicCnbUrl, BARE_MIRROR_DIR]);
  }

  if (res.status !== 0) {
    throw new Error(`Failed to clone clean bare repository from CNB (exit=${res.status}).`);
  }

  const showRef = runGitSafe(["--git-dir", BARE_MIRROR_DIR, "show-ref"]);
  if (showRef.status !== 0) {
    throw new Error(`Bare repository verification failed (exit=${showRef.status}).`);
  }
  console.log("[mirror] Clean bare repository with full commit history and tags is ready.");
}

function queryRemoteHeads(authedGitHubUrl, secretsToRedact) {
  const res = runGitSafe(
    ["--git-dir", BARE_MIRROR_DIR, "ls-remote", "--heads", authedGitHubUrl],
    secretsToRedact,
    { quiet: true },
  );
  if (res.status !== 0) {
    throw new Error(`git ls-remote failed on ${TARGET_PUBLIC_URL} (exit=${res.status}).`);
  }
  const heads = new Map();
  for (const line of String(res.stdout || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2) {
      heads.set(parts[1], parts[0]);
    }
  }
  return heads;
}

function listLocalRefs(prefix) {
  const res = runGitSafe(
    ["--git-dir", BARE_MIRROR_DIR, "for-each-ref", "--format=%(refname) %(objectname)", prefix],
    [],
    { quiet: true },
  );
  if (res.status !== 0) {
    return [];
  }
  const refs = [];
  for (const line of String(res.stdout || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [refName, sha] = line.trim().split(/\s+/);
    if (refName && sha) {
      refs.push({ refName, sha });
    }
  }
  return refs;
}

function isLocalAncestor(ancestorSha, descendantSha) {
  const exists = runGitSafe(
    ["--git-dir", BARE_MIRROR_DIR, "cat-file", "-e", `${ancestorSha}^{commit}`],
    [],
    { quiet: true },
  );
  if (exists.status !== 0) {
    return false;
  }
  const mb = runGitSafe(
    ["--git-dir", BARE_MIRROR_DIR, "merge-base", "--is-ancestor", ancestorSha, descendantSha],
    [],
    { quiet: true },
  );
  return mb.status === 0;
}

function computeBranchCheckpoints(localSha, remoteSha) {
  const rangeSpec = remoteSha && isLocalAncestor(remoteSha, localSha) ? `${remoteSha}..${localSha}` : localSha;
  const revList = runGitSafe(
    ["--git-dir", BARE_MIRROR_DIR, "rev-list", "--first-parent", "--reverse", rangeSpec],
    [],
    { quiet: true },
  );
  if (revList.status !== 0) {
    return [localSha];
  }
  const commits = String(revList.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (commits.length <= COMMIT_CHUNK_SIZE) {
    return [localSha];
  }
  const checkpoints = [];
  const tailSingleStepStart = Math.max(0, commits.length - 6);
  for (let index = COMMIT_CHUNK_SIZE - 1; index < tailSingleStepStart; index += COMMIT_CHUNK_SIZE) {
    checkpoints.push(commits[index]);
  }
  for (let index = tailSingleStepStart; index < commits.length; index += 1) {
    if (checkpoints[checkpoints.length - 1] !== commits[index]) {
      checkpoints.push(commits[index]);
    }
  }
  return checkpoints;
}

async function pushRefspecWithRetry(authedGitHubUrl, refspec, secretsToRedact, label) {
  const gitArgs = [
    "-c",
    "http.version=HTTP/1.1",
    "-c",
    "http.postBuffer=524288000",
    "-c",
    "http.lowSpeedLimit=1000",
    "-c",
    "http.lowSpeedTime=120",
    "--git-dir",
    BARE_MIRROR_DIR,
    "push",
    "--force",
    authedGitHubUrl,
    refspec,
  ];
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    console.log(`[mirror] Pushing ${label} to ${TARGET_PUBLIC_URL} (attempt ${attempt}/${maxAttempts}) ...`);
    const res = runGitSafe(gitArgs, secretsToRedact);
    if (res.status === 0) {
      return;
    }
    if (attempt < maxAttempts) {
      console.warn(`[mirror] git push (${label}) exited with ${res.status}; retrying in ${3 * attempt}s...`);
      await sleepMs(3000 * attempt);
    } else {
      throw new Error(`git push (${label}) failed after ${maxAttempts} attempts (exit=${res.status}).`);
    }
  }
}

function selectTargetBranches(localHeads, mode) {
  if (mode === "tags-only") {
    return [];
  }
  if (mode === "all-branches-and-tags") {
    return [...localHeads].sort((a, b) => {
      if (a.refName === "refs/heads/main") return -1;
      if (b.refName === "refs/heads/main") return 1;
      return a.refName.localeCompare(b.refName);
    });
  }
  // 默认主线镜像模式（branch-and-tags / main-and-tags）：
  // 只同步主分支 main（若不存在 main 则回退 master），避免将历史临时实验分支推送到公开 GitHub 仓库。
  const mainHead = localHeads.find((entry) => entry.refName === "refs/heads/main");
  if (mainHead) {
    return [mainHead];
  }
  const masterHead = localHeads.find((entry) => entry.refName === "refs/heads/master");
  return masterHead ? [masterHead] : [];
}

function verifyBranchIdentityHygiene(branchRef, branchSha) {
  const ownerLogin = String(TARGET_REPO.split("/")[0] || "").trim().toLowerCase();
  if (!ownerLogin) {
    return;
  }
  const expectedIdPrefix = ALLOWED_GITHUB_USER_ID ? `${ALLOWED_GITHUB_USER_ID}+` : "";
  const expectedLoginSuffix = `+${ownerLogin}@users.noreply.github.com`;
  const expectedLoginExact = `${ownerLogin}@users.noreply.github.com`;
  const logRes = runGitSafe(
    ["--git-dir", BARE_MIRROR_DIR, "log", "--format=%H|%ae|%ce", branchSha],
    [],
    { quiet: true },
  );
  if (logRes.status !== 0) {
    throw new Error(`Failed to inspect commit author emails for ${branchRef} (exit=${logRes.status}).`);
  }
  for (const rawLine of String(logRes.stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [commitSha, authorEmailRaw, committerEmailRaw] = line.split("|");
    for (const [role, emailRaw] of [
      ["author", authorEmailRaw],
      ["committer", committerEmailRaw],
    ]) {
      const email = String(emailRaw || "").trim().toLowerCase();
      const matchesImmutableUserId =
        Boolean(expectedIdPrefix) &&
        email.startsWith(expectedIdPrefix) &&
        email.endsWith("@users.noreply.github.com");
      const matchesCurrentLogin = email.endsWith(expectedLoginSuffix) || email === expectedLoginExact;
      if (!matchesImmutableUserId && !matchesCurrentLogin) {
        throw new Error(
          `Identity guard blocked mirror push on ${branchRef}: commit ${String(commitSha).slice(0, 8)} ${role} email does not match ${ownerLogin}'s GitHub noreply identity.`,
        );
      }
    }
  }
  console.log(`[mirror] Verified commit identity hygiene on ${branchRef} (100% ${ownerLogin} uid=${ALLOWED_GITHUB_USER_ID} noreply).`);
}

async function pushBareToGitHub(token, mode) {
  if (!fs.existsSync(BARE_MIRROR_DIR)) {
    cloneCleanBareFromCnb();
  }

  const encodedToken = encodeURIComponent(token);
  const secretsToRedact = [token, encodedToken];
  const authedGitHubUrl = `https://x-access-token:${encodedToken}@github.com/${TARGET_REPO}.git`;

  try {
    if (mode !== "tags-only") {
      const remoteHeads = queryRemoteHeads(authedGitHubUrl, secretsToRedact);
      const localHeads = listLocalRefs("refs/heads");
      const targetBranches = selectTargetBranches(localHeads, mode);
      if (targetBranches.length === 0) {
        throw new Error("No target branch found in bare CNB repository.");
      }

      for (const branch of targetBranches) {
        verifyBranchIdentityHygiene(branch.refName, branch.sha);
        const remoteSha = remoteHeads.get(branch.refName) || "";
        if (remoteSha === branch.sha) {
          console.log(`[mirror] ${branch.refName} is already up to date at ${branch.sha.slice(0, 8)}.`);
          continue;
        }
        const checkpoints = computeBranchCheckpoints(branch.sha, remoteSha);
        console.log(
          `[mirror] Syncing ${branch.refName} (${remoteSha ? remoteSha.slice(0, 8) : "empty"} -> ${branch.sha.slice(0, 8)}) in ${checkpoints.length} chunk(s)...`,
        );
        for (let idx = 0; idx < checkpoints.length; idx += 1) {
          const checkpointSha = checkpoints[idx];
          await pushRefspecWithRetry(
            authedGitHubUrl,
            `${checkpointSha}:${branch.refName}`,
            secretsToRedact,
            `${branch.refName} [${idx + 1}/${checkpoints.length} @ ${checkpointSha.slice(0, 8)}]`,
          );
        }
      }
    }

    const localTags = listLocalRefs("refs/tags");
    if (localTags.length > 0) {
      await pushRefspecWithRetry(
        authedGitHubUrl,
        "refs/tags/*:refs/tags/*",
        secretsToRedact,
        `tags (${localTags.length})`,
      );
    } else {
      console.log("[mirror] No git tags present in repository; skipping tag push.");
    }

    console.log(`[mirror] Successfully mirrored (${mode}) to ${TARGET_PUBLIC_URL}`);
  } finally {
    fs.rmSync(BARE_MIRROR_DIR, { recursive: true, force: true });
  }
}

async function main() {
  const stepArg = (process.argv.find((a) => a.startsWith("--step=")) || "--step=all").slice("--step=".length);
  const modeArg = (process.argv.find((a) => a.startsWith("--mode=")) || "--mode=branch-and-tags").slice("--mode=".length);
  const token = getTrimmedToken();

  if (stepArg === "check-env" || stepArg === "all") {
    if (!token || token.includes("你的") || token.length < 10) {
      throw new Error("GITHUB_TOKEN is missing or placeholder in secrets/github.yml.");
    }
    const tokenKind = token.startsWith("github_pat_")
      ? "fine-grained-pat"
      : token.startsWith("ghp_")
        ? "classic-pat"
        : "custom-token";
    console.log(`[mirror] GITHUB_TOKEN detected (${tokenKind}, length=${token.length}).`);
    if (stepArg === "check-env") {
      return;
    }
  }

  if (stepArg === "check-api" || stepArg === "all") {
    await checkGitHubRepoAccess(token);
    if (stepArg === "check-api") {
      return;
    }
  }

  if (stepArg === "check-receive-pack" || stepArg === "all") {
    await checkReceivePackWriteScope(token);
    if (stepArg === "check-receive-pack") {
      return;
    }
  }

  if (stepArg === "clone-bare" || stepArg === "all") {
    cloneCleanBareFromCnb();
    if (stepArg === "clone-bare") {
      return;
    }
  }

  if (stepArg === "push" || stepArg === "all") {
    await pushBareToGitHub(token, modeArg);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[mirror] ERROR: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  COMMIT_CHUNK_SIZE,
  TARGET_PUBLIC_URL,
  TARGET_REPO,
  computeBranchCheckpoints,
  redactSecrets,
  selectTargetBranches,
  verifyBranchIdentityHygiene,
};
