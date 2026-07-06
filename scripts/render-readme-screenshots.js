#!/usr/bin/env node
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, "assets", "screenshots");

function chromePath() {
  const candidates = [
    process.env.CHROME,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "google-chrome",
    "chromium"
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate.includes("/") && fs.existsSync(candidate)) return candidate;
    if (!candidate.includes("/")) return candidate;
  }
  throw new Error("Chrome or Chromium is required to render README screenshots.");
}

function scriptUrl(relativePath) {
  return pathToFileURL(path.join(ROOT, relativePath)).href;
}

function writeHarness(file) {
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>GitHub Auto Sync screenshot harness</title>
    <style>
      :root {
        --ls-primary-background-color: #111714;
        --ls-secondary-background-color: #18201c;
        --ls-primary-text-color: #f2f5ef;
        --ls-secondary-text-color: #aeb8ad;
        --ls-border-color: rgba(174, 184, 173, .18);
        --ls-link-text-color: #52b66b;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        overflow: hidden;
        background:
          radial-gradient(circle at 18% 22%, rgba(82, 182, 107, .12), transparent 28%),
          linear-gradient(135deg, #0b0f0d 0%, #111714 48%, #151b18 100%);
        color: var(--ls-primary-text-color);
        font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      .topbar {
        height: 48px;
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 18px;
        padding: 0 18px;
        border-bottom: 1px solid rgba(174, 184, 173, .12);
        background: rgba(12, 16, 14, .86);
      }
      .topbar .label {
        margin-right: auto;
        font-size: 13px;
        color: #aeb8ad;
      }
      .topbar .icon {
        width: 24px;
        height: 24px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: #edf2ea;
        font-size: 18px;
      }
      .page {
        padding: 28px 22px;
      }
      .note {
        width: 360px;
        border: 1px solid rgba(174, 184, 173, .16);
        border-radius: 8px;
        background: rgba(24, 32, 28, .62);
        padding: 18px;
        color: #aeb8ad;
        line-height: 1.55;
      }
      .note strong {
        display: block;
        margin-bottom: 8px;
        color: #f2f5ef;
        font-size: 20px;
      }
      .button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: inherit;
        text-decoration: none;
      }
      .ti-brand-github::before { content: "GH"; font-size: 11px; font-weight: 800; letter-spacing: 0; }
      body.ready .capture-ready { opacity: 1; }
    </style>
  </head>
  <body>
    <div class="topbar">
      <span class="label">Logseq toolbar</span>
      <span class="icon">⌘</span>
      <span class="icon">⌫</span>
      <span id="toolbar-slot"></span>
    </div>
    <main class="page">
      <div class="note">
        <strong>GitHub Auto Sync</strong>
        Encrypted staging sync with one-click actions, clear status, and recent history.
      </div>
    </main>
    <script>
      const scenario = new URLSearchParams(location.search).get("scenario") || "menu";
      const results = {
        success: {
          exitCode: 0,
          stdout: "source graph git status: clean\\nsync complete: committed=true encrypted_files=17 lfs_files=2",
          stderr: ""
        },
        cleanScan: {
          exitCode: 0,
          stdout: "source graph git status: clean",
          stderr: ""
        }
      };
      window.__fetchResult = results.success;
      window.__intervalFns = [];
      window.fetch = async () => ({
        ok: window.__fetchResult.exitCode === 0,
        async text() {
          return JSON.stringify(window.__fetchResult);
        }
      });
      window.logseq = {
        settings: {
          repoUrl: "git@github.com:kadaliao/logseq-graph.git",
          branch: "master",
          remoteName: "origin",
          encryptedSync: true,
          autoSync: true,
          syncServerUrl: "http://127.0.0.1:31937",
          quietAutoSyncFailures: true
        },
        UI: { showMsg() {} },
        App: {
          registerUIItem(_type, item) {
            document.getElementById("toolbar-slot").innerHTML = item.template;
          },
          registerCommandPalette() {}
        },
        provideModel(model) { this.model = model; },
        provideStyle(item) {
          const style = document.createElement("style");
          style.textContent = item.style;
          document.head.appendChild(style);
        },
        hideMainUI() {},
        useSettingsSchema() {},
        onSettingsChanged() {},
        beforeunload() {},
        ready(fn) {
          Promise.resolve(fn()).then(() => setTimeout(runScenario, 0));
          return Promise.resolve();
        }
      };
      window.setInterval = (fn) => {
        window.__intervalFns.push(fn);
        return window.__intervalFns.length;
      };
      window.clearInterval = () => {};
      function wait(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
      }
      async function runScenario() {
        if (scenario === "menu") {
          window.logseq.model.githubAutoSyncMenu();
        } else if (scenario === "status") {
          window.__fetchResult = results.cleanScan;
          window.logseq.model.githubAutoSyncStatus();
          await wait(80);
        } else if (scenario === "history") {
          window.__fetchResult = results.success;
          window.logseq.model.githubAutoSyncNow();
          await wait(160);
          window.__fetchResult = results.success;
          window.logseq.model.githubAutoSyncNow();
          await wait(160);
          window.logseq.model.githubAutoSyncHistory();
          await wait(80);
        }
        document.body.classList.add("ready");
      }
    </script>
    <script src="${scriptUrl("dist/sync-core.js")}"></script>
    <script src="${scriptUrl("dist/main.js")}"></script>
  </body>
</html>`;
  fs.writeFileSync(file, html);
}

function render(chrome, harness, scenario, outFile, size) {
  const result = spawnSync(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--run-all-compositor-stages-before-draw",
      "--virtual-time-budget=3000",
      `--window-size=${size}`,
      `--screenshot=${outFile}`,
      `${pathToFileURL(harness).href}?scenario=${encodeURIComponent(scenario)}`
    ],
    { encoding: "utf8" }
  );
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `Chrome failed for ${scenario}`);
  }
}

function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "logseq-github-auto-sync-shots-"));
  const harness = path.join(tempDir, "harness.html");
  writeHarness(harness);
  const chrome = chromePath();
  const shots = [
    ["menu", "toolbar-menu.png", "720,420"],
    ["status", "status-panel.png", "720,500"],
    ["history", "sync-history.png", "720,760"]
  ];
  for (const [scenario, name, size] of shots) {
    const outFile = path.join(OUT_DIR, name);
    render(chrome, harness, scenario, outFile, size);
    console.log(path.relative(ROOT, outFile));
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
}

try {
  main();
} catch (error) {
  console.error(error && error.message ? error.message : String(error));
  process.exit(1);
}
