const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const pluginRoot = path.resolve(__dirname, "..");
const helper = path.join(pluginRoot, "scripts", "sync-helper.js");
const age = process.env.LOGSEQ_GITHUB_SYNC_AGE || "age";
const ageKeygen = process.env.LOGSEQ_GITHUB_SYNC_AGE_KEYGEN || "age-keygen";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "logseq-two-way-sync-test-"));
const remote = path.join(tmp, "remote.git");
const graphA = path.join(tmp, "graph-a");
const graphB = path.join(tmp, "graph-b");
const identity = path.join(tmp, "identity.txt");
const recipients = path.join(tmp, "recipients.txt");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || process.cwd(),
    encoding: "utf8",
    maxBuffer: 30 * 1024 * 1024,
    env: Object.assign({}, process.env, options.env || {})
  });
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`${command} ${args.join(" ")} failed\nstdout=${result.stdout}\nstderr=${result.stderr}`);
  }
  return result;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function helperArgs(command) {
  return [
    helper,
    command,
    "--repo-url", remote,
    "--branch", "master",
    "--age-path", age,
    "--recipients-path", recipients,
    "--identity-path", identity,
    "--encrypted-tags", "encrypted",
    "--large-file-storage", "false",
    "--commit-message", "two-way test"
  ];
}

function sync(graph, options = {}) {
  return run("node", helperArgs("sync"), { cwd: graph, allowFailure: options.allowFailure });
}

try {
  fs.mkdirSync(graphA, { recursive: true });
  run("git", ["init", "--bare", remote]);
  run(ageKeygen, ["-o", identity]);
  fs.writeFileSync(recipients, run(ageKeygen, ["-y", identity]).stdout);

  write(path.join(graphA, ".gitignore"), "logseq/bak/\n");
  write(path.join(graphA, "pages", "Secret.md"), `tags:: encrypted\n- api_key = sk-${"a".repeat(28)}\n`);
  write(path.join(graphA, "pages", "Merge.md"), "- first: original\n- middle: stable\n- last: original\n");
  write(path.join(graphA, "pages", "Conflict.md"), "- value: original\n");
  assert.match(sync(graphA).stdout, /sync complete/);

  run("git", ["clone", "--branch", "master", remote, graphB]);
  run("node", [helper, "decrypt-working-tree", "--age-path", age, "--identity-path", identity], { cwd: graphB });
  run("node", helperArgs("adopt-remote-baseline"), { cwd: graphB });

  write(path.join(graphB, "pages", "RemoteOnly.md"), "- from device B\n");
  assert.match(sync(graphB).stdout, /committed=true/);
  write(path.join(graphA, "pages", "LocalOnly.md"), "- from device A\n");
  const unionSync = sync(graphA);
  assert.match(unionSync.stdout, /pulled_files=1/);
  assert(fs.existsSync(path.join(graphA, "pages", "RemoteOnly.md")));
  assert(fs.existsSync(path.join(graphA, "pages", "LocalOnly.md")));
  sync(graphB);
  assert(fs.existsSync(path.join(graphB, "pages", "LocalOnly.md")));

  fs.rmSync(path.join(graphB, "pages", "RemoteOnly.md"));
  sync(graphB);
  const deleteSync = sync(graphA);
  assert.match(deleteSync.stdout, /deleted_files=1/);
  assert(!fs.existsSync(path.join(graphA, "pages", "RemoteOnly.md")));

  const ignoredBackup = path.join(graphA, "logseq", "bak", "ignored.md");
  write(ignoredBackup, "- local Logseq backup\n");
  const headBeforeIgnoredSync = run("git", ["--git-dir", remote, "rev-parse", "master"]).stdout.trim();
  const ignoredSync = sync(graphA);
  assert.match(ignoredSync.stdout, /committed=false/);
  assert.match(ignoredSync.stdout, /ignored_files=1/);
  assert(fs.existsSync(ignoredBackup), "ignored local files must never be deleted by remote sync");
  assert.strictEqual(run("git", ["--git-dir", remote, "rev-parse", "master"]).stdout.trim(), headBeforeIgnoredSync);
  const baselineAfterIgnoredSync = JSON.parse(fs.readFileSync(path.join(graphA, ".logseq-github-auto-sync", "baseline-v1.json"), "utf8"));
  assert(!baselineAfterIgnoredSync.files["logseq/bak/ignored.md"]);

  write(path.join(graphA, "pages", "Merge.md"), "- first: original\n- middle: stable\n- last: device A\n");
  write(path.join(graphB, "pages", "Merge.md"), "- first: device B\n- middle: stable\n- last: original\n");
  sync(graphB);
  const mergeSync = sync(graphA);
  assert.match(mergeSync.stdout, /merged_files=1/);
  const merged = fs.readFileSync(path.join(graphA, "pages", "Merge.md"), "utf8");
  assert(merged.includes("first: device B"));
  assert(merged.includes("last: device A"));

  sync(graphB);

  const safetyFiles = Array.from({ length: 25 }, (_, index) => `pages/Safety-${index}.md`);
  safetyFiles.forEach((rel, index) => write(path.join(graphA, rel), `- protected ${index}\n`));
  sync(graphA);
  sync(graphB);
  const remoteHeadBeforeMassDeletion = run("git", ["--git-dir", remote, "rev-parse", "master"]).stdout.trim();
  safetyFiles.forEach((rel) => fs.rmSync(path.join(graphB, rel)));
  const massDeletionSync = sync(graphB, { allowFailure: true });
  assert.strictEqual(massDeletionSync.status, 5);
  assert.match(massDeletionSync.stderr, /mass deletion blocked/);
  assert.match(massDeletionSync.stderr, /No graph files or GitHub commits were changed/);
  assert.strictEqual(run("git", ["--git-dir", remote, "rev-parse", "master"]).stdout.trim(), remoteHeadBeforeMassDeletion);
  safetyFiles.forEach((rel, index) => write(path.join(graphB, rel), `- protected ${index}\n`));

  const stagingB = path.join(graphB, ".logseq-github-auto-sync", "sync-repo");
  run("git", ["rm", "--", ...safetyFiles], { cwd: stagingB });
  run("git", ["commit", "-m", "simulate remote mass deletion"], { cwd: stagingB });
  const remoteMassDeletionCommit = run("git", ["rev-parse", "HEAD"], { cwd: stagingB }).stdout.trim();
  run("git", ["push", "origin", "master"], { cwd: stagingB });
  const pullMassDeletionSync = sync(graphA, { allowFailure: true });
  assert.strictEqual(pullMassDeletionSync.status, 5);
  assert.match(pullMassDeletionSync.stderr, /mass deletion blocked/);
  safetyFiles.forEach((rel) => assert(fs.existsSync(path.join(graphA, rel)), `${rel} must survive blocked remote deletion`));
  run("git", ["revert", "--no-edit", remoteMassDeletionCommit], { cwd: stagingB });
  run("git", ["push", "origin", "master"], { cwd: stagingB });
  sync(graphA);

  write(path.join(graphA, "pages", "Conflict.md"), "- value: device A\n");
  write(path.join(graphB, "pages", "Conflict.md"), "- value: device B\n");
  sync(graphB);
  const remoteHeadBeforeConflict = run("git", ["--git-dir", remote, "rev-parse", "master"]).stdout.trim();
  const conflictSync = sync(graphA, { allowFailure: true });
  assert.strictEqual(conflictSync.status, 3);
  assert.match(conflictSync.stderr, /sync conflicts detected/);
  assert.strictEqual(fs.readFileSync(path.join(graphA, "pages", "Conflict.md"), "utf8"), "- value: device A\n");
  assert.strictEqual(run("git", ["--git-dir", remote, "rev-parse", "master"]).stdout.trim(), remoteHeadBeforeConflict);
  const conflictReports = fs.readdirSync(path.join(graphA, ".logseq-github-auto-sync", "conflicts"));
  assert(conflictReports.length > 0);

  console.log("bidirectional sync tests passed");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
