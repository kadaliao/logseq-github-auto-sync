#!/usr/bin/env node


const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const core = require("../dist/sync-core.js");
const mergeCore = require("./sync-merge.js");

const AGE_HEADER = "age-encryption.org/v1";
const AGE_ARMOR_HEADER = "-----BEGIN AGE ENCRYPTED FILE-----";
const STATE_DIR = ".logseq-github-auto-sync";
const STAGING_DIR = "sync-repo";
const BASELINE_FILE = "baseline-v1.json";
const RUNS_DIR = "runs";
const CONFLICTS_DIR = "conflicts";
const ROLLBACKS_DIR = "rollbacks";
const DEFAULT_AUTHOR_NAME = "Logseq GitHub Auto Sync";
const DEFAULT_AUTHOR_EMAIL = "logseq-github-auto-sync.local";
const GIT = process.env.LOGSEQ_GITHUB_SYNC_GIT || "git";
const RSYNC = process.env.LOGSEQ_GITHUB_SYNC_RSYNC || "rsync";

// Generate cryptographically secure temporary file suffix
function generateTempSuffix() {
  return crypto.randomBytes(16).toString("hex");
}

// Safely clean up temporary files
function cleanupTempFiles(...paths) {
  for (const p of paths) {
    if (!p) continue;
    try {
      if (fs.existsSync(p)) fs.rmSync(p, { force: true });
    } catch (_) {
      // Best effort cleanup
    }
  }
}

// Atomic rename with cleanup on failure
function atomicRename(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (error) {
    cleanupTempFiles(src);
    throw error;
  }
}

class SyncError extends Error {
  constructor(message, exitCode = 1) {
    super(core.redactGitOutput(message));
    this.name = "SyncError";
    this.exitCode = exitCode;
  }
}

function fail(message, code = 1) {
  throw new SyncError(message, code);
}

function expandHome(value) {
  if (!value) return value;
  return String(value).replace(/^~(?=$|\/)/, os.homedir());
}

function parseArgs(argv) {
  const command = argv[2] || "help";
  const opts = {};
  for (let i = 3; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    const next = argv[i + 1];
    if (next == null || next.startsWith("--")) {
      opts[key] = "true";
    } else {
      opts[key] = next;
      i += 1;
    }
  }
  return { command, opts };
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || process.cwd(),
    encoding: Object.hasOwn(options, "encoding") ? options.encoding : "utf8",
    maxBuffer: options.maxBuffer || 20 * 1024 * 1024,
    env: Object.assign({}, process.env, options.env || {}),
    input: options.input
  });

  if (result.error && !options.allowFailure) {
    throw result.error;
  }
  if (result.status !== 0 && !options.allowFailure) {
    const output = `${result.stdout || ""}${result.stderr || ""}`.trim();
    throw new Error(`${command} ${args.join(" ")} failed: ${output}`);
  }
  return result;
}

function git(cwd, args, options = {}) {
  return run(GIT, args, Object.assign({}, options, { cwd }));
}

function getGraphRoot() {
  // 1. Environment variable (explicit)
  const envGraph = process.env.LOGSEQ_GITHUB_SYNC_GRAPH;
  if (envGraph) return expandHome(envGraph);

  // 2. Git top-level (if we're in a git repo)
  const result = git(process.cwd(), ["rev-parse", "--show-toplevel"], { allowFailure: true });
  if (result.status === 0 && result.stdout.trim()) return result.stdout.trim();

  // 3. Current directory
  return process.cwd();
}

function normalizeOptions(raw) {
  const cfg = core.normalizeSettings({
    repoUrl: raw.repoUrl || "",
    remoteName: raw.remoteName || "origin",
    branch: raw.branch || "master",
    pullBeforePush: false,
    commitMessage: raw.commitMessage || "Auto sync Logseq graph",
    encryptedTags: raw.encryptedTags || "encrypted, secret",
    agePath: raw.agePath || "age",
    recipientsPath: raw.recipientsPath || "~/.config/logseq-github-auto-sync/recipients.txt",
    identityPath: raw.identityPath || "~/.config/logseq-github-auto-sync/identity.txt",
    largeFileStorage: raw.largeFileStorage == null ? true : raw.largeFileStorage,
    lfsThresholdMb: raw.lfsThresholdMb || 50,
    authorName: raw.authorName || "",
    authorEmail: raw.authorEmail || ""
  });
  cfg.agePath = expandHome(cfg.agePath);
  cfg.recipientsPath = expandHome(cfg.recipientsPath);
  cfg.identityPath = expandHome(cfg.identityPath);
  cfg.lfsThresholdBytes = parseLfsThresholdBytes(raw, cfg.lfsThresholdMb);
  return cfg;
}

function parseLfsThresholdBytes(raw, thresholdMb) {
  if (raw.lfsThresholdBytes != null) {
    const bytes = Number(raw.lfsThresholdBytes);
    if (Number.isFinite(bytes) && bytes > 0) return Math.floor(bytes);
  }
  return Math.floor(Number(thresholdMb || 50) * 1024 * 1024);
}

function ensureExecutable(commandPath, label) {
  const result = run(commandPath, ["--version"], { allowFailure: true });
  if (result.status !== 0) {
    fail(`${label} is not executable: ${commandPath}`);
  }
}

function ensureFile(filePath, label) {
  if (!filePath || !fs.existsSync(filePath)) fail(`${label} does not exist: ${filePath}`);
}

function ensureDir(dir, mode) {
  fs.mkdirSync(dir, { recursive: true, mode: mode || 0o755 });
  if (mode) fs.chmodSync(dir, mode);
}

function copySnapshot(sourceRoot, destinationRoot) {
  ensureDir(destinationRoot);
  const result = run(RSYNC, [
    "-a",
    "--delete",
    "--exclude=.git",
    `--exclude=${STATE_DIR}`,
    `${sourceRoot.replace(/\/$/, "")}/`,
    `${destinationRoot.replace(/\/$/, "")}/`
  ], { allowFailure: true });
  if (result.status !== 0) {
    fail(`rsync failed: ${(result.stderr || result.stdout || "").trim()}`);
  }
}

function atomicWriteJson(file, value) {
  ensureDir(path.dirname(file), 0o700);
  const tmp = `${file}.tmp-${generateTempSuffix()}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  } catch (error) {
    cleanupTempFiles(tmp);
    throw error;
  }
}

function baselinePath(stateRoot) {
  return path.join(stateRoot, BASELINE_FILE);
}

function readBaseline(stateRoot, stagingRoot, cfg) {
  const file = baselinePath(stateRoot);
  if (!fs.existsSync(file)) return null;
  try {
    const baseline = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      baseline.version !== 1 ||
      baseline.repoUrl !== cfg.repoUrl ||
      baseline.remoteName !== cfg.remoteName ||
      baseline.branch !== cfg.branch ||
      !baseline.remoteHead ||
      !baseline.files
    ) return null;
    const commit = git(stagingRoot, ["cat-file", "-e", `${baseline.remoteHead}^{commit}`], { allowFailure: true });
    return commit.status === 0 ? baseline : null;
  } catch (_error) {
    return null;
  }
}

function saveBaseline(stateRoot, cfg, remoteHead, files) {
  atomicWriteJson(baselinePath(stateRoot), {
    version: 1,
    repoUrl: cfg.repoUrl,
    remoteName: cfg.remoteName,
    branch: cfg.branch,
    remoteHead,
    savedAt: new Date().toISOString(),
    files
  });
}

function acquireSyncLock(stateRoot) {
  ensureDir(stateRoot, 0o700);
  const lock = path.join(stateRoot, "sync.lock");
  try {
    const fd = fs.openSync(lock, "wx", 0o600);
    fs.writeFileSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
    fs.closeSync(fd);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const ageMs = Date.now() - fs.statSync(lock).mtimeMs;
    if (ageMs > 6 * 60 * 60 * 1000) {
      fs.rmSync(lock, { force: true });
      return acquireSyncLock(stateRoot);
    }
    fail("another encrypted sync is already running; wait for it to finish");
  }
  return () => fs.rmSync(lock, { force: true });
}

function copyEntryAtomic(source, destination) {
  ensureDir(path.dirname(destination));
  const tmp = `${destination}.sync-tmp-${generateTempSuffix()}`;
  cleanupTempFiles(tmp);
  try {
    const stat = fs.lstatSync(source);
    if (stat.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(source), tmp);
    } else {
      fs.copyFileSync(source, tmp);
      fs.chmodSync(tmp, stat.mode & 0o777);
    }
    fs.renameSync(tmp, destination);
  } catch (error) {
    cleanupTempFiles(tmp);
    throw error;
  }
}

function entryAt(root, rel) {
  try {
    return mergeCore.entryFor(path.join(root, rel));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function materializeBaseFile(stagingRoot, baseline, rel, destination, cfg) {
  const result = git(stagingRoot, ["show", `${baseline.remoteHead}:${rel}`], {
    allowFailure: true,
    encoding: null,
    maxBuffer: 100 * 1024 * 1024
  });
  if (result.status !== 0 || !Buffer.isBuffer(result.stdout)) return false;
  ensureDir(path.dirname(destination), 0o700);
  const encrypted = `${destination}.age`;
  const output = isAgeEncrypted(result.stdout) ? encrypted : destination;
  fs.writeFileSync(output, result.stdout, { mode: 0o600 });
  if (output === encrypted) {
    const decrypt = run(cfg.agePath, ["-d", "-i", cfg.identityPath, "-o", destination, encrypted], { allowFailure: true });
    fs.rmSync(encrypted, { force: true });
    if (decrypt.status !== 0) return false;
  }
  const baseEntry = baseline.files[rel];
  if (baseEntry && baseEntry.mode != null) fs.chmodSync(destination, baseEntry.mode);
  return Boolean(baseEntry && mergeCore.entriesEqual(mergeCore.entryFor(destination), baseEntry));
}

function tryTextMerge(item, localRoot, remoteRoot, stagingRoot, baseline, mergeInputsRoot, cfg) {
  if (!item.base || !item.local || !item.remote) return null;
  const localFile = path.join(localRoot, item.path);
  const remoteFile = path.join(remoteRoot, item.path);
  if (!mergeCore.isMergeableText(localFile, item.local) || !mergeCore.isMergeableText(remoteFile, item.remote)) {
    return null;
  }

  const baseFile = path.join(mergeInputsRoot, item.path);
  if (!materializeBaseFile(stagingRoot, baseline, item.path, baseFile, cfg)) return null;
  if (!mergeCore.isMergeableText(baseFile, item.base)) return null;

  const result = git(process.cwd(), ["merge-file", "-p", localFile, baseFile, remoteFile], {
    allowFailure: true,
    maxBuffer: 100 * 1024 * 1024
  });
  if (result.status !== 0) return null;
  return result.stdout;
}

function writeConflictReport(stateRoot, conflicts, baseline) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const conflictRoot = path.join(stateRoot, CONFLICTS_DIR, stamp);
  ensureDir(conflictRoot, 0o700);
  const report = {
    version: 1,
    createdAt: new Date().toISOString(),
    baselineHead: baseline ? baseline.remoteHead : null,
    conflicts
  };
  atomicWriteJson(path.join(conflictRoot, "report.json"), report);
  return path.join(conflictRoot, "report.json");
}

function collectIgnoredPaths(repoRoots, candidatePaths) {
  const ignored = new Set();
  if (candidatePaths.length === 0) return ignored;
  const input = Buffer.from(`${candidatePaths.join("\0")}\0`);
  for (const repoRoot of repoRoots) {
    const inside = git(repoRoot, ["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
    if (inside.status !== 0) continue;
    const result = git(repoRoot, ["check-ignore", "--stdin", "-z"], {
      allowFailure: true,
      encoding: null,
      input
    });
    const output = Buffer.isBuffer(result.stdout) ? result.stdout.toString("utf8") : String(result.stdout || "");
    output.split("\0").filter(Boolean).forEach((rel) => ignored.add(rel));
  }
  return ignored;
}

function filterManifest(files, ignoredPaths) {
  return Object.fromEntries(Object.entries(files || {}).filter(([rel]) => !ignoredPaths.has(rel)));
}

function removeIgnoredSnapshotFiles(root, ignoredPaths) {
  for (const rel of ignoredPaths) fs.rmSync(path.join(root, rel), { recursive: true, force: true });
}

function buildMergedSnapshot(
  localRoot,
  remoteRoot,
  mergedRoot,
  stagingRoot,
  baseline,
  stateRoot,
  cfg,
  localFilesAll,
  remoteFilesAll,
  ignoredPaths
) {
  copySnapshot(localRoot, mergedRoot);
  const baseFiles = baseline ? filterManifest(baseline.files, ignoredPaths) : {};
  const localFiles = filterManifest(localFilesAll, ignoredPaths);
  const remoteFiles = filterManifest(remoteFilesAll, ignoredPaths);
  const plan = mergeCore.planThreeWayMerge(baseFiles, localFiles, remoteFiles);
  const mergeInputsRoot = path.join(path.dirname(mergedRoot), "merge-inputs");
  const conflicts = [];
  let pulled = 0;
  let deleted = 0;
  let autoMerged = 0;

  for (const item of plan) {
    const destination = path.join(mergedRoot, item.path);
    if (item.action === "keep-local") continue;
    if (item.action === "take-remote") {
      if (item.remote) {
        copyEntryAtomic(path.join(remoteRoot, item.path), destination);
        pulled += 1;
      } else {
        fs.rmSync(destination, { recursive: true, force: true });
        deleted += 1;
      }
      continue;
    }

    const mergedText = baseline
      ? tryTextMerge(item, localRoot, remoteRoot, stagingRoot, baseline, mergeInputsRoot, cfg)
      : null;
    if (mergedText != null) {
      fs.writeFileSync(destination, mergedText, { mode: item.local.mode });
      autoMerged += 1;
      continue;
    }
    conflicts.push({
      path: item.path,
      reason: baseline ? "both-sides-changed" : "baseline-required",
      base: item.base,
      local: item.local,
      remote: item.remote
    });
  }

  if (conflicts.length > 0) {
    const report = writeConflictReport(stateRoot, conflicts, baseline);
    const preview = conflicts.slice(0, 12).map((item) => item.path).join(", ");
    fail(`sync conflicts detected (${conflicts.length}): ${preview}. No graph files or GitHub commits were changed. Report: ${report}`, 3);
  }

  return {
    baseFiles,
    localFiles,
    remoteFiles,
    mergedFiles: mergeCore.createManifest(mergedRoot, { ignoredPaths }),
    ignoredPaths,
    pulled,
    deleted,
    autoMerged
  };
}

function assertSafeSnapshotTransition(label, beforeFiles, afterFiles) {
  const risk = mergeCore.deletionRisk(beforeFiles, afterFiles);
  if (!risk.blocked) return;
  const percent = Math.round(risk.deletedRatio * 100);
  const preview = risk.deletedPaths.slice(0, 12).join(", ");
  fail(
    `mass deletion blocked for ${label}: ${risk.deletedCount}/${risk.beforeCount} files (${percent}%) would be deleted` +
      `${preview ? `: ${preview}` : ""}. No graph files or GitHub commits were changed.`,
    5
  );
}

function applyMergedSnapshot(graphRoot, mergedRoot, localFiles, mergedFiles, stateRoot) {
  const paths = new Set([...Object.keys(localFiles), ...Object.keys(mergedFiles)]);
  const changed = Array.from(paths).filter((rel) => !mergeCore.entriesEqual(localFiles[rel], mergedFiles[rel])).sort();
  if (changed.length === 0) return { changed: 0, deleted: 0, rollbackRoot: "" };

  for (const rel of changed) {
    const current = entryAt(graphRoot, rel);
    if (!mergeCore.entriesEqual(current, localFiles[rel] || null)) {
      fail(`graph changed during sync at ${rel}; no remote changes were applied. Retry after Logseq finishes writing`, 4);
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rollbackRoot = path.join(stateRoot, ROLLBACKS_DIR, stamp);
  ensureDir(rollbackRoot, 0o700);
  atomicWriteJson(path.join(rollbackRoot, "manifest.json"), {
    version: 1,
    createdAt: new Date().toISOString(),
    paths: changed.map((rel) => ({ path: rel, existed: Boolean(localFiles[rel]) }))
  });

  const applied = [];
  try {
    for (const rel of changed) {
      const target = path.join(graphRoot, rel);
      if (localFiles[rel]) copyEntryAtomic(target, path.join(rollbackRoot, "files", rel));
      if (mergedFiles[rel]) copyEntryAtomic(path.join(mergedRoot, rel), target);
      else fs.rmSync(target, { recursive: true, force: true });
      applied.push(rel);
    }
  } catch (error) {
    for (const rel of applied.reverse()) {
      const target = path.join(graphRoot, rel);
      if (localFiles[rel]) copyEntryAtomic(path.join(rollbackRoot, "files", rel), target);
      else fs.rmSync(target, { recursive: true, force: true });
    }
    throw error;
  }

  return {
    changed: changed.length,
    deleted: changed.filter((rel) => !mergedFiles[rel]).length,
    rollbackRoot
  };
}

function ensureStagingRepo(stagingRoot, cfg, graphRoot) {
  ensureDir(stagingRoot);
  if (!fs.existsSync(path.join(stagingRoot, ".git"))) {
    git(stagingRoot, ["init"], { allowFailure: false });
  }

  abortInProgressGitOperation(stagingRoot);
  git(stagingRoot, ["config", "user.name", resolveCommitAuthorName(cfg, graphRoot)], { allowFailure: false });
  git(stagingRoot, ["config", "user.email", resolveCommitAuthorEmail(cfg, graphRoot)], { allowFailure: false });

  const remote = git(stagingRoot, ["remote", "get-url", cfg.remoteName], { allowFailure: true });
  if (remote.status !== 0 || !remote.stdout.trim()) {
    git(stagingRoot, ["remote", "add", cfg.remoteName, cfg.repoUrl], { allowFailure: false });
  } else if (remote.stdout.trim() !== cfg.repoUrl) {
    git(stagingRoot, ["remote", "set-url", cfg.remoteName, cfg.repoUrl], { allowFailure: false });
  }

  resetStagingToRemoteBase(stagingRoot, cfg);
}

function abortInProgressGitOperation(stagingRoot) {
  const gitDir = path.join(stagingRoot, ".git");
  if (!fs.existsSync(gitDir)) return;
  clearStaleIndexLock(stagingRoot);
  if (fs.existsSync(path.join(gitDir, "rebase-merge")) || fs.existsSync(path.join(gitDir, "rebase-apply"))) {
    git(stagingRoot, ["rebase", "--abort"], { allowFailure: true });
  }
  if (fs.existsSync(path.join(gitDir, "MERGE_HEAD"))) {
    git(stagingRoot, ["merge", "--abort"], { allowFailure: true });
  }
}

function clearStaleIndexLock(stagingRoot) {
  const lockPath = path.join(stagingRoot, ".git", "index.lock");
  if (!fs.existsSync(lockPath)) return;
  fs.rmSync(lockPath, { force: true });
  console.log("removed stale git index lock");
}

function resetStagingToRemoteBase(stagingRoot, cfg) {
  if (remoteBranchExists(stagingRoot, cfg)) {
    git(stagingRoot, ["fetch", cfg.remoteName, cfg.branch], { allowFailure: false });
    git(stagingRoot, ["checkout", "-B", cfg.branch, `${cfg.remoteName}/${cfg.branch}`], { allowFailure: false });
    git(stagingRoot, ["reset", "--hard", `${cfg.remoteName}/${cfg.branch}`], { allowFailure: false });
    git(stagingRoot, ["clean", "-fdx"], { allowFailure: false });
    return;
  }

  git(stagingRoot, ["symbolic-ref", "HEAD", `refs/heads/${cfg.branch}`], { allowFailure: false });
  git(stagingRoot, ["update-ref", "-d", `refs/heads/${cfg.branch}`], { allowFailure: false });
  git(stagingRoot, ["read-tree", "--empty"], { allowFailure: false });
  git(stagingRoot, ["clean", "-fdx"], { allowFailure: true });
}

function gitConfigOrDefault(repoRoot, key, fallback) {
  const local = git(repoRoot, ["config", key], { allowFailure: true });
  if (local.status === 0 && local.stdout.trim()) return local.stdout.trim();
  const global = run(GIT, ["config", "--global", key], { allowFailure: true });
  if (global.status === 0 && global.stdout.trim()) return global.stdout.trim();
  return fallback;
}

function sourceGraphGitStatus(graphRoot) {
  const inside = git(graphRoot, ["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
  if (inside.status !== 0 || inside.stdout.trim() !== "true") {
    return "source graph git status: unavailable not_git_repo=true";
  }

  const status = git(graphRoot, ["status", "--porcelain=v1", "--untracked-files=all"], { allowFailure: true });
  if (status.status !== 0) {
    return "source graph git status: unavailable git_status_failed=true";
  }

  const lines = status.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .filter((line) => !line.slice(3).startsWith(`${STATE_DIR}/`));
  if (lines.length === 0) return "source graph git status: clean";

  let tracked = 0;
  let untracked = 0;
  let deleted = 0;
  for (const line of lines) {
    const code = line.slice(0, 2);
    if (code === "??") {
      untracked += 1;
      continue;
    }
    tracked += 1;
    if (code.includes("D")) deleted += 1;
  }

  return `source graph git status: dirty tracked_changes=${tracked} untracked=${untracked} deleted=${deleted}`;
}

function resolveCommitAuthorName(cfg, graphRoot) {
  return cfg.authorName || gitConfigOrDefault(graphRoot, "user.name", DEFAULT_AUTHOR_NAME);
}

function resolveCommitAuthorEmail(cfg, graphRoot) {
  return cfg.authorEmail || gitConfigOrDefault(graphRoot, "user.email", DEFAULT_AUTHOR_EMAIL);
}

function walkFiles(root, predicate) {
  const out = [];
  if (!fs.existsSync(root)) return out;

  // Use iterative approach with explicit stack to avoid recursion depth issues
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    try {
      const entries = fs.readdirSync(current, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (!predicate || predicate(full)) {
          out.push(full);
        }
      }
    } catch (error) {
      // Skip directories we can't read (permission errors, etc.)
      console.warn(`Cannot read directory ${current}: ${error.message}`);
    }
  }
  return out;
}

function walkWorkingTreeFiles(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;

  // Use iterative approach with explicit stack to avoid recursion depth issues
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    try {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (entry.name === ".git") continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else {
          out.push(full);
        }
      }
    } catch (error) {
      // Skip directories we can't read
      console.warn(`Cannot read directory ${current}: ${error.message}`);
    }
  }
  return out;
}

function relativePath(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

function isLikelyText(buffer) {
  if (!buffer || buffer.length === 0) return true;
  return !buffer.subarray(0, Math.min(buffer.length, 4096)).includes(0);
}

function isAgeEncrypted(buffer) {
  const head = buffer.subarray(0, Math.max(AGE_HEADER.length, AGE_ARMOR_HEADER.length)).toString("utf8");
  return head.startsWith(AGE_HEADER) || head.startsWith(AGE_ARMOR_HEADER);
}

function noteFiles(root) {
  return [path.join(root, "pages"), path.join(root, "journals")].flatMap((dir) =>
    walkFiles(dir, (file) => file.endsWith(".md"))
  );
}

function decryptableFiles(root) {
  return ["pages", "journals", "assets"].flatMap((dirName) =>
    walkFiles(path.join(root, dirName))
  );
}

function encryptTaggedFiles(stagingRoot, cfg) {
  const encrypted = [];
  for (const file of noteFiles(stagingRoot)) {
    const buffer = fs.readFileSync(file);
    if (isAgeEncrypted(buffer)) continue;
    if (!isLikelyText(buffer)) continue;

    const content = buffer.toString("utf8");
    if (!core.contentHasEncryptedTag(content, cfg.encryptedTags)) continue;

    const tmp = `${file}.age-tmp-${generateTempSuffix()}`;
    try {
      const result = run(cfg.agePath, ["-a", "-R", cfg.recipientsPath, "-o", tmp, file], { allowFailure: true });
      if (result.status !== 0) {
        throw new Error(`age encryption failed: ${result.stderr || result.stdout}`);
      }
      atomicRename(tmp, file);
      encrypted.push(relativePath(stagingRoot, file));
    } catch (error) {
      cleanupTempFiles(tmp);
      fail(`age encryption failed for ${relativePath(stagingRoot, file)}: ${error.message}`);
    }
  }
  return encrypted;
}

function encryptLikelySecretAssets(stagingRoot, cfg) {
  const encrypted = [];
  const assetsRoot = path.join(stagingRoot, "assets");
  for (const file of walkFiles(assetsRoot)) {
    const buffer = fs.readFileSync(file);
    if (isAgeEncrypted(buffer)) continue;
    if (!isLikelyText(buffer)) continue;
    const rel = relativePath(stagingRoot, file);
    const hits = scanLikelySecrets(stagingRoot, { includeOnlyPaths: new Set([rel]) });
    if (hits.length === 0) continue;
    const tmp = `${file}.age-tmp-${generateTempSuffix()}`;
    try {
      const result = run(cfg.agePath, ["-a", "-R", cfg.recipientsPath, "-o", tmp, file], { allowFailure: true });
      if (result.status !== 0) {
        throw new Error(`age encryption failed: ${result.stderr || result.stdout}`);
      }
      atomicRename(tmp, file);
      encrypted.push(rel);
    } catch (error) {
      cleanupTempFiles(tmp);
      fail(`age encryption failed for ${rel}: ${error.message}`);
    }
  }
  return encrypted;
}

function decryptWorkingTree(root, cfg) {
  ensureFile(cfg.identityPath, "age identity file");
  const decrypted = [];
  for (const file of decryptableFiles(root)) {
    const buffer = fs.readFileSync(file);
    if (!isAgeEncrypted(buffer)) continue;
    const tmp = `${file}.plain-tmp-${generateTempSuffix()}`;
    try {
      const result = run(cfg.agePath, ["-d", "-i", cfg.identityPath, "-o", tmp, file], { allowFailure: true });
      if (result.status !== 0) {
        throw new Error(`age decrypt failed: ${result.stderr || result.stdout}`);
      }
      atomicRename(tmp, file);
      decrypted.push(relativePath(root, file));
    } catch (error) {
      cleanupTempFiles(tmp);
      fail(`age decrypt failed for ${relativePath(root, file)}: ${error.message}`);
    }
  }
  return decrypted;
}

function scanLikelySecrets(root, options = {}) {
  const hits = [];
  const scanRoots = ["pages", "journals", "assets"].map((name) => path.join(root, name));
  for (const scanRoot of scanRoots) {
    for (const file of walkFiles(scanRoot)) {
      const buffer = fs.readFileSync(file);
      if (isAgeEncrypted(buffer)) continue;
      if (!isLikelyText(buffer)) continue;

      const rel = relativePath(root, file);
      if (options.includeOnlyPaths && !options.includeOnlyPaths.has(rel)) continue;
      const content = buffer.toString("utf8");

      // Skip scanning if the page opts out via a sync-ignored tag
      if (/tags::.*scan-ignored/i.test(content) || /#scan-ignored\b/i.test(content)) continue;

      if (options.onlyUntaggedNotes && (rel.startsWith("pages/") || rel.startsWith("journals/"))) {
        if (core.contentHasEncryptedTag(content, options.encryptedTags)) continue;
      }

      // Scan line by line for single-line patterns
      const lines = content.split(/\r?\n/);
      lines.forEach((line, idx) => {
        const secrets = core.detectLikelySecrets(line);
        for (const hit of secrets) {
          hits.push({ path: rel, line: idx + 1, kind: hit.kind });
          break;
        }
      });

      // Scan for multi-line patterns (e.g., key on line N, value on line N+1 or N+2)
      for (let i = 0; i < lines.length; i++) {
        // Check if this line contains a secret key
        const multilinePattern = /\b(api[_-]?key|secret|token|password|passwd|access[_-]?key)\b\s*[:=]/i;
        if (multilinePattern.test(lines[i])) {
          // Check next 2 lines for the value
          for (let j = i + 1; j <= Math.min(i + 2, lines.length - 1); j++) {
            const nextLine = lines[j];
            // Match a value that looks like a secret (16+ chars of base64/hex/alphanumeric)
            const valueMatch = nextLine.match(/["']?([A-Za-z0-9_./+=-]{16,})["']?\s*$/);
            if (valueMatch && !core.detectLikelySecrets(nextLine).length) {
              hits.push({
                path: rel,
                line: j + 1,
                kind: "multiline-secret"
              });
              break; // Only report once per key
            }
          }
        }
      }
    }
  }
  return hits;
}

function scanTaggedFiles(root, encryptedTags) {
  return noteFiles(root)
    .filter((file) => {
      const buffer = fs.readFileSync(file);
      return isLikelyText(buffer) && core.contentHasEncryptedTag(buffer.toString("utf8"), encryptedTags);
    })
    .map((file) => relativePath(root, file));
}

function printHits(label, hits) {
  console.log(`${label}: ${hits.length}`);
  for (const hit of hits.slice(0, 40)) {
    console.log(`${hit.path}:${hit.line} (${hit.kind})`);
  }
  if (hits.length > 40) console.log(`+${hits.length - 40} more`);
}

function remoteBranchExists(stagingRoot, cfg) {
  const result = git(stagingRoot, ["ls-remote", "--exit-code", "--heads", cfg.remoteName, cfg.branch], {
    allowFailure: true
  });
  return result.status === 0;
}

function currentHead(stagingRoot) {
  const result = git(stagingRoot, ["rev-parse", "HEAD"], { allowFailure: true });
  return result.status === 0 ? result.stdout.trim() : "";
}

function remoteBranchHead(stagingRoot, cfg) {
  const result = git(stagingRoot, ["ls-remote", cfg.remoteName, `refs/heads/${cfg.branch}`], {
    allowFailure: true
  });
  if (result.status !== 0 || !result.stdout.trim()) return "";
  const firstLine = result.stdout.trim().split(/\r?\n/)[0] || "";
  return firstLine.split(/\s+/)[0] || "";
}

function pushFailureOutput(result) {
  return `${result.stderr || ""}${result.stdout ? `\n${result.stdout}` : ""}`.trim();
}

function remoteMatchesLocalHead(stagingRoot, cfg) {
  const localHead = currentHead(stagingRoot);
  if (!localHead) return false;
  return remoteBranchHead(stagingRoot, cfg) === localHead;
}

function configureLargeFileStorage(stagingRoot, cfg) {
  if (!cfg.largeFileStorage) return [];
  const largeFiles = walkWorkingTreeFiles(stagingRoot)
    .filter((file) => fs.statSync(file).size >= cfg.lfsThresholdBytes)
    .map((file) => relativePath(stagingRoot, file))
    .filter((rel) => rel !== ".gitattributes")
    .sort();

  if (largeFiles.length === 0) return [];

  const lfs = git(stagingRoot, ["lfs", "version"], { allowFailure: true });
  if (lfs.status !== 0) {
    fail("git-lfs is required for large files. Install it with: brew install git-lfs");
  }
  git(stagingRoot, ["lfs", "install", "--local"], { allowFailure: false });
  for (const rel of largeFiles) {
    git(stagingRoot, ["lfs", "track", "--", rel], { allowFailure: false });
  }
  return largeFiles;
}

function commitAndPush(stagingRoot, cfg, encryptedCount, lfsCount) {
  git(stagingRoot, ["add", "-A"], { allowFailure: false });
  const diff = git(stagingRoot, ["diff", "--cached", "--quiet"], { allowFailure: true });
  let committed = false;

  if (diff.status !== 0) {
    const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    git(stagingRoot, ["commit", "-m", `${cfg.commitMessage} (${timestamp})`], { allowFailure: false });
    committed = true;
  }

  const push = git(stagingRoot, ["push", "-u", cfg.remoteName, cfg.branch], { allowFailure: true });
  if (push.status !== 0) {
    const output = pushFailureOutput(push);
    if (remoteMatchesLocalHead(stagingRoot, cfg)) {
      console.warn(
        "git push returned an error after the remote branch was updated; treating sync as complete."
      );
      console.warn(output);
    } else {
      throw new Error(`${GIT} push -u ${cfg.remoteName} ${cfg.branch} failed: ${output}`);
    }
  }
  return { committed, encryptedCount, lfsCount };
}

function commandSync(cfg) {
  if (!cfg.repoUrl) fail("repoUrl is required for sync");
  ensureExecutable(cfg.agePath, "age");
  ensureFile(cfg.recipientsPath, "age recipients file");
  ensureFile(cfg.identityPath, "age identity file");

  const graphRoot = getGraphRoot();
  const sourceStatus = sourceGraphGitStatus(graphRoot);
  const stateRoot = path.join(graphRoot, STATE_DIR);
  const stagingRoot = path.join(stateRoot, STAGING_DIR);
  const releaseLock = acquireSyncLock(stateRoot);
  const runRoot = path.join(stateRoot, RUNS_DIR, generateTempSuffix());
  let syncResult = { committed: false, encryptedCount: 0, lfsCount: 0 };

  try {
    ensureDir(runRoot, 0o700);
    ensureStagingRepo(stagingRoot, cfg, graphRoot);
    const remoteHeadBefore = currentHead(stagingRoot);
    const localRoot = path.join(runRoot, "local");
    const remoteRoot = path.join(runRoot, "remote");
    const mergedRoot = path.join(runRoot, "merged");
    copySnapshot(graphRoot, localRoot);
    copySnapshot(stagingRoot, remoteRoot);
    const remoteDecrypted = decryptWorkingTree(remoteRoot, cfg);
    const localFilesAll = mergeCore.createManifest(localRoot);
    const remoteFilesAll = mergeCore.createManifest(remoteRoot);
    const candidatePaths = Array.from(new Set([
      ...Object.keys(localFilesAll),
      ...Object.keys(remoteFilesAll)
    ])).sort();
    const ignoredPaths = collectIgnoredPaths([graphRoot, stagingRoot], candidatePaths);

    const baseline = readBaseline(stateRoot, stagingRoot, cfg);
    const mergeResult = buildMergedSnapshot(
      localRoot,
      remoteRoot,
      mergedRoot,
      stagingRoot,
      baseline,
      stateRoot,
      cfg,
      localFilesAll,
      remoteFilesAll,
      ignoredPaths
    );
    if (baseline) assertSafeSnapshotTransition("saved baseline", mergeResult.baseFiles, mergeResult.mergedFiles);
    assertSafeSnapshotTransition("local graph", mergeResult.localFiles, mergeResult.mergedFiles);
    assertSafeSnapshotTransition("GitHub snapshot", mergeResult.remoteFiles, mergeResult.mergedFiles);
    const applyResult = applyMergedSnapshot(
      graphRoot,
      mergedRoot,
      mergeResult.localFiles,
      mergeResult.mergedFiles,
      stateRoot
    );

    if (!remoteHeadBefore || !mergeCore.manifestMatches(mergeResult.mergedFiles, mergeResult.remoteFiles)) {
      copySnapshot(mergedRoot, stagingRoot);
      removeIgnoredSnapshotFiles(stagingRoot, mergeResult.ignoredPaths);
      const encrypted = encryptTaggedFiles(stagingRoot, cfg);
      const encryptedAssets = encryptLikelySecretAssets(stagingRoot, cfg);
      const remainingHits = scanLikelySecrets(stagingRoot, { encryptedTags: cfg.encryptedTags });
      if (remainingHits.length > 0) {
        printHits("remaining likely secrets after encryption", remainingHits);
        fail("sync aborted because likely secrets remain outside encrypted tagged files", 2);
      }
      const lfsFiles = configureLargeFileStorage(stagingRoot, cfg);
      syncResult = commitAndPush(stagingRoot, cfg, encrypted.length + encryptedAssets.length, lfsFiles.length);
    }

    const remoteHeadAfter = currentHead(stagingRoot);
    if (!remoteHeadAfter) fail("sync completed without a Git commit; baseline was not updated");
    saveBaseline(stateRoot, cfg, remoteHeadAfter, mergeResult.mergedFiles);
    console.log(sourceStatus);
    console.log(
      `graph update: pulled_files=${mergeResult.pulled} deleted_files=${applyResult.deleted} ` +
      `auto_merged_files=${mergeResult.autoMerged} remote_decrypted_files=${remoteDecrypted.length} ` +
      `ignored_files=${mergeResult.ignoredPaths.size}`
    );
    if (applyResult.rollbackRoot) console.log(`local rollback: ${applyResult.rollbackRoot}`);
    console.log(
      `sync complete: committed=${syncResult.committed} encrypted_files=${syncResult.encryptedCount} ` +
      `lfs_files=${syncResult.lfsCount} pulled_files=${mergeResult.pulled} ` +
      `deleted_files=${applyResult.deleted} merged_files=${mergeResult.autoMerged}`
    );
  } finally {
    fs.rmSync(runRoot, { recursive: true, force: true });
    releaseLock();
  }
}

function commandAdoptRemoteBaseline(cfg) {
  if (!cfg.repoUrl) fail("repoUrl is required for adopt-remote-baseline");
  ensureExecutable(cfg.agePath, "age");
  ensureFile(cfg.identityPath, "age identity file");

  const graphRoot = getGraphRoot();
  const stateRoot = path.join(graphRoot, STATE_DIR);
  const stagingRoot = path.join(stateRoot, STAGING_DIR);
  const releaseLock = acquireSyncLock(stateRoot);
  const runRoot = path.join(stateRoot, RUNS_DIR, generateTempSuffix());
  try {
    ensureDir(runRoot, 0o700);
    ensureStagingRepo(stagingRoot, cfg, graphRoot);
    const remoteHead = currentHead(stagingRoot);
    if (!remoteHead || !remoteBranchExists(stagingRoot, cfg)) fail("remote branch does not exist; no baseline was adopted");
    const remoteRoot = path.join(runRoot, "remote");
    copySnapshot(stagingRoot, remoteRoot);
    const decrypted = decryptWorkingTree(remoteRoot, cfg);
    const files = mergeCore.createManifest(remoteRoot);
    saveBaseline(stateRoot, cfg, remoteHead, files);
    console.log(`remote baseline adopted: head=${remoteHead} files=${Object.keys(files).length} decrypted_files=${decrypted.length}`);
    console.log("The graph and GitHub were not modified. The next sync will treat graph differences as local changes.");
  } finally {
    fs.rmSync(runRoot, { recursive: true, force: true });
    releaseLock();
  }
}

function commandScan(cfg) {
  const graphRoot = getGraphRoot();
  console.log(sourceGraphGitStatus(graphRoot));
  console.log(`commit author: ${resolveCommitAuthorName(cfg, graphRoot)} <${resolveCommitAuthorEmail(cfg, graphRoot)}>`);
  const tagged = scanTaggedFiles(graphRoot, cfg.encryptedTags);
  const hits = scanLikelySecrets(graphRoot, {
    onlyUntaggedNotes: true,
    encryptedTags: cfg.encryptedTags
  });
  const assetHits = hits.filter((hit) => hit.path.startsWith("assets/"));
  const untaggedNoteHits = hits.filter((hit) => !hit.path.startsWith("assets/"));
  console.log(`encrypted tags: ${core.splitEncryptedTags(cfg.encryptedTags).join(", ")}`);
  console.log(`tagged note files: ${tagged.length}`);
  tagged.slice(0, 40).forEach((file) => console.log(file));
  if (tagged.length > 40) console.log(`+${tagged.length - 40} more tagged files`);
  printHits("untagged note likely secrets", untaggedNoteHits);
  printHits("asset likely secrets auto-encrypted during sync", assetHits);
  if (untaggedNoteHits.length > 0) process.exit(2);
}

function commandDecryptWorkingTree(cfg) {
  ensureExecutable(cfg.agePath, "age");
  const root = getGraphRoot();
  const decrypted = decryptWorkingTree(root, cfg);
  console.log(`decrypted files: ${decrypted.length}`);
  decrypted.slice(0, 40).forEach((file) => console.log(file));
  if (decrypted.length > 40) console.log(`+${decrypted.length - 40} more decrypted files`);
}

function commandHelp() {
  console.log(`Usage:
  sync-helper.js sync --repo-url <url> --recipients-path <path> [--branch master] [--encrypted-tags encrypted,secret]
  sync-helper.js scan [--encrypted-tags encrypted,secret]
  sync-helper.js decrypt-working-tree --identity-path <path>
  sync-helper.js adopt-remote-baseline --repo-url <url> --identity-path <path>
`);
}

const { command, opts } = parseArgs(process.argv);
const cfg = normalizeOptions(opts);

try {
  if (command === "sync") commandSync(cfg);
  else if (command === "scan") commandScan(cfg);
  else if (command === "decrypt-working-tree") commandDecryptWorkingTree(cfg);
  else if (command === "adopt-remote-baseline") commandAdoptRemoteBaseline(cfg);
  else commandHelp();
} catch (error) {
  console.error(core.redactGitOutput(error && error.message ? error.message : String(error)));
  process.exit(error && error.exitCode ? error.exitCode : 1);
}
