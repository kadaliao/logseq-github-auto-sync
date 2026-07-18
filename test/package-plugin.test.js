const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const pluginRoot = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "logseq-package-test-"));
const outDir = path.join(tmp, "release output");
const pkg = require(path.join(pluginRoot, "package.json"));
const pluginMetadata = require(path.join(pluginRoot, "plugin.json"));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || pluginRoot,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`${command} ${args.join(" ")} failed\nstdout=${result.stdout}\nstderr=${result.stderr}`);
  }
  return result;
}

try {
  assert.strictEqual(typeof pkg.author, "string", "package.json author must be renderable by Logseq");
  assert.strictEqual(typeof pluginMetadata.author, "string", "plugin.json author must be renderable by Logseq");

  const result = run("node", ["scripts/package-plugin.js", "--out", outDir]);
  assert.match(result.stdout, new RegExp(`created .+logseq-github-auto-sync-${pkg.version.replace(/\./g, "\\.")}\\.zip`));

  const zipPath = path.join(outDir, `logseq-github-auto-sync-${pkg.version}.zip`);
  assert(fs.existsSync(zipPath), "expected release zip to exist");

  const listing = run("unzip", ["-Z1", zipPath]).stdout.trim().split(/\r?\n/).sort();
  const requiredEntries = [
    "logseq-github-auto-sync/dist/index.html",
    "logseq-github-auto-sync/dist/main.js",
    "logseq-github-auto-sync/dist/sync-core.js",
    "logseq-github-auto-sync/icon.svg",
    "logseq-github-auto-sync/package.json",
    "logseq-github-auto-sync/plugin.json",
    "logseq-github-auto-sync/README.md",
    "logseq-github-auto-sync/assets/screenshots/toolbar-menu.png",
    "logseq-github-auto-sync/assets/screenshots/status-panel.png",
    "logseq-github-auto-sync/assets/screenshots/sync-history.png",
    "logseq-github-auto-sync/scripts/sync-helper.js",
    "logseq-github-auto-sync/scripts/sync-merge.js",
    "logseq-github-auto-sync/scripts/sync-server.js",
  ];
  for (const entry of requiredEntries) {
    assert(listing.includes(entry), `missing zip entry: ${entry}`);
  }
  const packagedPackage = JSON.parse(run("unzip", ["-p", zipPath, "logseq-github-auto-sync/package.json"]).stdout);
  const packagedPlugin = JSON.parse(run("unzip", ["-p", zipPath, "logseq-github-auto-sync/plugin.json"]).stdout);
  assert.strictEqual(typeof packagedPackage.author, "string", "packaged package.json author must be a string");
  assert.strictEqual(typeof packagedPlugin.author, "string", "packaged plugin.json author must be a string");
  assert(!listing.some((entry) => entry.includes("/test/")), "release zip should not include tests");
  assert(!listing.some((entry) => entry.includes("/.git/")), "release zip should not include git metadata");

  const pathSensitiveEntries = listing.filter((entry) => /\.(?:js|md|json)$/.test(entry));
  for (const entry of pathSensitiveEntries) {
    const content = run("unzip", ["-p", zipPath, entry]).stdout;
    assert(!/\/Users\/(?:liaoxingyi|YOUR_USER)\b/.test(content), `release entry contains a user-specific path: ${entry}`);
    for (const hardcodedPath of [
      "/opt/homebrew/bin/node",
      "/usr/local/bin/node",
      "/usr/bin/node",
      "/opt/homebrew/bin/age",
      "/usr/bin/git",
      "/usr/bin/rsync",
    ]) {
      assert(!content.includes(JSON.stringify(hardcodedPath)), `release entry hardcodes executable path ${hardcodedPath}: ${entry}`);
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log("package plugin tests passed");
