# GitHub Auto Sync for Logseq

Encrypt and synchronize your Logseq graph across devices through GitHub with automatic secret scanning and safe three-way merges.

> 📖 **阅读 / Read**: [中文版](README-zh.md) | English (this page)

## Features

- 🔒 Encrypts tagged files with **age** before syncing
- 🔄 Fetches, decrypts, and three-way merges remote changes before any push
- 🛑 Stops without changing GitHub when both devices modify the same content
- ↩️ Creates local rollback copies before applying remote changes
- 🚫 Keeps Git-ignored local files out of baselines, scans, and remote deletion handling
- 🔍 Scans for secrets (API keys, tokens, passwords) before push
- 📦 Git LFS support for large files
- ⏰ Auto-sync with configurable intervals
- 🛡️ Works with any Logseq graph (no hardcoded paths)
- 🔕 Keeps retryable auto-sync network failures quiet by default

## Screenshots

Toolbar menu:

![GitHub Auto Sync toolbar menu](assets/screenshots/toolbar-menu.png)

Status panel:

![GitHub Auto Sync status panel](assets/screenshots/status-panel.png)

Recent successful sync history:

![GitHub Auto Sync successful sync history](assets/screenshots/sync-history.png)

## Quick Start

### 1. Install

```bash
# Install dependencies
brew install age git-lfs  # macOS
# or: sudo apt install age git-lfs  # Linux
```

### 2. Install Plugin

Download `logseq-github-auto-sync-<version>.zip` from the [GitHub releases](https://github.com/kadaliao/logseq-github-auto-sync/releases), unzip it, and place the extracted `logseq-github-auto-sync` folder under `~/.logseq/plugins/`.

For local development or manual installation from source:

```bash
git clone git@github.com:kadaliao/logseq-github-auto-sync.git ~/logseq-github-auto-sync
npm --prefix ~/logseq-github-auto-sync run package
unzip ~/logseq-github-auto-sync/release/logseq-github-auto-sync-*.zip -d ~/.logseq/plugins
```

### 3. Setup Encryption Keys

```bash
# Create key directory
mkdir -p ~/.config/logseq-github-auto-sync
chmod 700 ~/.config/logseq-github-auto-sync
umask 077

# Generate keys (keep identity.txt secret!)
age-keygen -o ~/.config/logseq-github-auto-sync/identity.txt
age-keygen -y ~/.config/logseq-github-auto-sync/identity.txt > ~/.config/logseq-github-auto-sync/recipients.txt

chmod 600 ~/.config/logseq-github-auto-sync/identity.txt
chmod 644 ~/.config/logseq-github-auto-sync/recipients.txt
```

⚠️ **Backup `identity.txt` to a safe location! Never commit it to Git.**

### 4. Start Local Sync Server

```bash
node ~/.logseq/plugins/logseq-github-auto-sync/scripts/sync-server.js
```

Keep the local server running while syncing. Restart Logseq → Settings → Plugins → Enable **GitHub Auto Sync**.

### 5. Configure

- Set **GitHub repo URL** (e.g., `git@github.com:you/private-logseq.git`)
- Verify **Age path**, **Recipients path**, and **Identity path**

## Usage

### Mark Files for Encryption

Add tags to your notes:

```markdown
tags:: encrypted
```

Or inline: `#encrypted`

### Sync

Click the GitHub Auto Sync toolbar icon or use Command Palette:

```
GitHub Auto Sync: encrypted sync now
```

Encrypted notes are stored as ASCII-armored age text, so GitHub can render the encrypted `.md` files as text instead of binary blobs.

Each sync snapshots the local graph, fetches and decrypts the latest remote snapshot, and compares both sides with the last successful baseline. Remote-only and local-only changes are combined, non-overlapping text edits are merged, and remote deletions are applied only when the local copy is unchanged. A same-file conflict stops the entire operation before graph files are changed or a commit is pushed.

A mass-deletion circuit breaker compares the merged result with the saved baseline, local graph, and GitHub snapshot. High-risk deletion batches stop before any local mutation or push; inspect the affected device and backups instead of retrying blindly.

When upgrading from `v0.2.x`, the first sync may request a baseline because older releases did not record one. Adopt the current remote commit as the comparison baseline without changing either side:

```bash
cd /path/to/your/logseq-graph
node ~/.logseq/plugins/logseq-github-auto-sync/scripts/sync-helper.js adopt-remote-baseline \
  --repo-url git@github.com:you/private-logseq.git \
  --branch master \
  --age-path age \
  --identity-path ~/.config/logseq-github-auto-sync/identity.txt
```

Use this migration command only after confirming that the current graph contains the local changes you intend to keep.

The toolbar uses one GitHub Auto Sync entry. Click it to open a compact menu with current sync state, recent history, sync action, and settings.

Manual sync shows a start notification and a completion summary. Timed/startup/shutdown syncs keep retryable network failures quiet by default; those failures are recorded in recent history as warnings so a short offline period does not create a stack of error popups. For troubleshooting, use:

```
GitHub Auto Sync: show last sync log
GitHub Auto Sync: show recent sync history
GitHub Auto Sync: show encryption status
```

The normal panel and history stay focused on **two-way GitHub sync**. The full helper output, including pulled, deleted, merged, encrypted, and rollback counts, remains available from the last sync log command.

## Settings

| Setting | Default | Description |
| --------- | --------- | ------------- |
| `repoUrl` | (required) | GitHub repository URL |
| `encryptedTags` | `encrypted, secret` | Tags that trigger encryption |
| `agePath` | `age` | age command or path |
| `recipientsPath` | `~/.config/logseq-github-auto-sync/recipients.txt` | Public key file used for encryption |
| `identityPath` | `~/.config/logseq-github-auto-sync/identity.txt` | Private identity used locally to decrypt remote snapshots |
| `autoSync` | `false` | Enable timed auto-sync |
| `syncIntervalMinutes` | `15` | Sync interval (min: 1) |
| `syncOnShutdown` | `false` | Best-effort sync during shutdown; disabled by default so conflicts stay visible |
| `lfsThresholdMb` | `50` | Files ≥ this size use Git LFS |
| `authorName` | empty | Commit author name. Empty means load from the graph repo's `git config user.name`, then global git config |
| `authorEmail` | empty | Commit author email. Empty means load from the graph repo's `git config user.email`, then global git config |
| `showDetailedLogs` | `false` | Show command output in sync popups |
| `quietAutoSyncFailures` | `true` | Keep retryable auto-sync network failures in history instead of showing error popups |

Commit author settings are optional. If both fields are empty, the helper uses the Logseq graph's Git config first, then your global Git config, and finally falls back to the plugin default.

## Secret Detection

Blocks sync if high-confidence secrets are found in unencrypted files:

- Private keys (RSA, SSH, etc.)
- AWS access keys
- GitHub tokens
- OpenAI API keys
- Slack tokens
- Generic `api_key`, `secret`, `password` patterns (16+ chars)

### Skipping false positives

The detector is heuristic, so it can flag content that isn't actually a secret. Instead of tuning every edge case, you can opt a page out of scanning entirely by adding a `scan-ignored` tag. A file is skipped when its content contains either:

- `tags:: scan-ignored` (Logseq page property)
- `#scan-ignored` (inline tag)

The match is case-insensitive. Scanning continues normally for every other file, so real secrets are still caught. Only use this on pages you've confirmed are safe to sync unencrypted.


## Requirements

- **Logseq** 0.8.0+
- **Node.js** 18+ (for helper scripts)
- **age** 1.0+ (encryption)
- **git** 2.30+
- **git-lfs** (optional, for large files)
- **rsync** (fast file copying)

## Troubleshooting

### "Sync server is not reachable"

```bash
node ~/logseq-github-auto-sync/scripts/sync-server.js
```

### "sync conflicts detected"

No graph files or GitHub commits were changed. Open the `report.json` path shown in the last sync log, reconcile the listed paths in Logseq, and run sync again. The local graph, remote commit, and prior baseline remain available.

### "Remaining likely secrets"

Tag the file with `tags:: encrypted` or manually encrypt it.
If it's a false positive on content that is safe to sync unencrypted, add `tags:: scan-ignored` (or `#scan-ignored`) to skip scanning for that page.

### Large files not uploading

```bash
brew install git-lfs
git lfs install
```

## Docs

- 📖 [Full Documentation (EN)](QUICKSTART.md) | [完整文档 (中文)](QUICKSTART-zh.md)
- 🏗️ [Architecture (EN)](ARCHITECTURE.md) | [架构说明 (中文)](ARCHITECTURE-zh.md)
- 🔐 [Encryption & Key Management (EN)](ENCRYPTION-GUIDE.md) | [加密与密钥管理 (中文)](ENCRYPTION-GUIDE-zh.md)
- 🤝 [Contributing (EN)](CONTRIBUTING.md) | [贡献指南 (中文)](CONTRIBUTING-zh.md)

## License

MIT
