(() => {
	const core = window.LogseqGitHubSyncCore;
	let timerId = null;
	let syncPromise = null;
	let lastStatus = "Not synced yet";
	let lastLog = "No sync log yet.";
	let popoverOpen = false;
	let outsideClickDocument = null;
	let outsideClickHandler = null;
	const syncHistory = [];
	const toolbarKey = "github-auto-sync";
	const statusPanel = {
		sync: {
			icon: "⚪",
			label: "Not synced yet",
			detail: "No sync attempt in this Logseq session yet.",
		},
		source: {
			icon: "⚪",
			label: "Original graph folder",
			detail: "Unknown until the helper runs.",
		},
	};

	// Safe API wrapper with feature detection
	const api = {
		showSettings: () => {
			if (typeof logseq?.showSettingsUI === "function") {
				logseq.showSettingsUI();
			} else {
				console.warn("logseq.showSettingsUI not available in this version");
			}
		},
		showMessage: (message, type) => {
			if (typeof logseq?.UI?.showMsg === "function") {
				logseq.UI.showMsg(
					String(message || "").slice(0, 1200),
					type || "success",
				);
			} else {
				console.log(`[GitHub Auto Sync] ${type || "info"}: ${message}`);
			}
		},
	};

	const settingsSchema = [
		{
			key: "repoUrl",
			type: "string",
			default: "",
			title: "GitHub repo URL",
			description:
				"SSH or HTTPS remote, for example git@github.com:user/private-logseq.git.",
		},
		{
			key: "branch",
			type: "string",
			default: "master",
			title: "Branch",
			description: "The branch used for encrypted two-way synchronization.",
		},
		{
			key: "remoteName",
			type: "string",
			default: "origin",
			title: "Remote name",
			description: "Usually origin.",
		},
		{
			key: "syncServerUrl",
			type: "string",
			default: "http://127.0.0.1:31937",
			title: "Local sync server URL",
			description:
				"Local helper server used to run encrypted sync outside the Logseq plugin sandbox.",
		},
		{
			key: "encryptedSync",
			type: "boolean",
			default: true,
			title: "Use encrypted two-way sync",
			description:
				"Decrypt the remote snapshot locally, merge it with this graph, then push only an encrypted sanitized copy.",
		},
		{
			key: "encryptedTags",
			type: "string",
			default: "encrypted, secret",
			title: "Encrypted tags",
			description:
				"Comma-separated Logseq tags. Files containing tags:: encrypted or #encrypted are encrypted in GitHub.",
		},
		{
			key: "agePath",
			type: "string",
			default: "age",
			title: "age executable path",
			description:
				"age CLI command or path. Use age when it is available in PATH.",
		},
		{
			key: "recipientsPath",
			type: "string",
			default: "~/.config/logseq-github-auto-sync/recipients.txt",
			title: "age recipients file",
			description:
				"Public recipient file used for encryption. Safe to back up.",
		},
		{
			key: "identityPath",
			type: "string",
			default: "~/.config/logseq-github-auto-sync/identity.txt",
			title: "age identity file",
			description:
				"Private identity used locally to decrypt remote snapshots before merging. Never commit or paste it.",
		},
		{
			key: "largeFileStorage",
			type: "boolean",
			default: true,
			title: "Use Git LFS for large files",
			description:
				"Track large assets in the encrypted staging repo with Git LFS so GitHub accepts the full graph.",
		},
		{
			key: "lfsThresholdMb",
			type: "number",
			default: 50,
			title: "Git LFS threshold MB",
			description:
				"Files at or above this size are tracked with Git LFS. GitHub rejects normal Git blobs over 100 MB.",
		},
		{
			key: "autoSync",
			type: "boolean",
			default: false,
			title: "Enable timed auto sync",
			description:
				"Run encrypted sync on a timer while Logseq is open. Manual sync always remains available.",
		},
		{
			key: "syncIntervalMinutes",
			type: "number",
			default: 15,
			title: "Sync interval minutes",
			description:
				"Minimum is 1 minute. Used only when timed auto sync is enabled.",
		},
		{
			key: "syncOnStart",
			type: "boolean",
			default: false,
			title: "Sync after plugin starts",
			description: "Run one sync shortly after Logseq loads the plugin.",
		},
		{
			key: "syncOnShutdown",
			type: "boolean",
			default: false,
			title: "Sync when Logseq closes",
			description:
				"Best-effort two-way sync while Logseq is closing. Disabled by default so conflicts remain visible.",
		},
		{
			key: "pullBeforePush",
			type: "boolean",
			default: false,
			title: "Legacy pull before push (ignored)",
			description:
				"Deprecated compatibility setting. Two-way sync always fetches, decrypts, and safely merges the remote snapshot before any push.",
		},
		{
			key: "commitMessage",
			type: "string",
			default: "Auto sync Logseq graph",
			title: "Commit message",
			description:
				"Message used for automatic commits. A timestamp is appended.",
		},
		{
			key: "authorName",
			type: "string",
			default: "",
			title: "Commit author name",
			description:
				"Leave empty to use this graph's git user.name, then global git user.name, then the plugin default.",
		},
		{
			key: "authorEmail",
			type: "string",
			default: "",
			title: "Commit author email",
			description:
				"Leave empty to use this graph's git user.email, then global git user.email, then the plugin default.",
		},
		{
			key: "showDetailedLogs",
			type: "boolean",
			default: false,
			title: "Show detailed sync logs",
			description:
				"Show command output in sync popups. Keep this off for quieter notifications.",
		},
		{
			key: "quietAutoSyncFailures",
			type: "boolean",
			default: true,
			title: "Quiet auto-sync network failures",
			description:
				"For timed, startup, and shutdown syncs, keep retryable network failures in history instead of showing error popups.",
		},
	];

	function settings() {
		return core.normalizeSettings(logseq.settings || {});
	}

	function notify(message, type) {
		api.showMessage(message, type);
	}

	function syncServerUrl(cfg) {
		return String(cfg.syncServerUrl || "http://127.0.0.1:31937").replace(
			/\/+$/,
			"",
		);
	}

	function cleanOutput(result) {
		return core
			.redactGitOutput(
				`${result.stdout || ""}${result.stderr ? `\n${result.stderr}` : ""}`,
			)
			.trim();
	}

	function syncSummary(result) {
		const output = cleanOutput(result);
		const match = output.match(
			/sync complete: committed=(\w+) encrypted_files=(\d+) lfs_files=(\d+)(?: pulled_files=(\d+) deleted_files=(\d+) merged_files=(\d+))?/,
		);
		if (!match) return "Two-way GitHub sync complete.";
		const committed =
			match[1] === "true" ? "committed changes" : "remote already current";
		const merged =
			match[4] == null
				? ""
				: `, pulled ${match[4]} file(s), applied ${match[5]} deletion(s), merged ${match[6]} file(s)`;
		return `Two-way GitHub sync complete: ${committed}${merged}, encrypted ${match[2]} file(s), LFS ${match[3]} file(s).`;
	}

	function errorMessage(error) {
		return core.redactGitOutput(error && error.message ? error.message : error);
	}

	function isAutomaticTrigger(trigger) {
		return ["timer", "startup", "shutdown"].includes(String(trigger || ""));
	}

	function includesAny(value, patterns) {
		return patterns.some((pattern) => value.includes(pattern));
	}

	function classifySyncFailure(error) {
		const raw = errorMessage(error);
		const lower = raw.toLowerCase();
		const detail = raw.slice(0, 180);

		if (lower.includes("mass deletion blocked")) {
			return {
				status: "warning",
				icon: "⚠",
				label: "Mass deletion blocked",
				summary:
					"Sync stopped before changing the graph or GitHub because too many files would be deleted.",
				detail,
				notifyType: "warning",
				quietAuto: false,
			};
		}

		if (lower.includes("sync conflicts detected")) {
			return {
				status: "warning",
				icon: "⚠",
				label: "Two-way sync needs conflict resolution",
				summary:
					"Both devices changed the same content. Nothing was pushed; review the local conflict report.",
				detail,
				notifyType: "warning",
				quietAuto: false,
			};
		}

		if (lower.includes("graph changed during sync")) {
			return {
				status: "warning",
				icon: "⚠",
				label: "Graph changed during sync",
				summary:
					"Logseq edited a file during sync. Nothing was pushed; retry after the write finishes.",
				detail,
				notifyType: "warning",
				quietAuto: true,
			};
		}

		if (
			includesAny(lower, [
				"broken pipe",
				"ssl_error_syscall",
				"connection reset by peer",
				"recv failure",
				"send failure",
				"unable to access",
				"could not resolve host",
				"failed to connect",
				"operation timed out",
				"connection timed out",
				"network is unreachable",
				"unexpected disconnect",
				"remote end hung up unexpectedly",
			])
		) {
			return {
				status: "warning",
				icon: "⚠",
				label: "GitHub temporarily unreachable",
				summary: "GitHub is temporarily unreachable. Sync will retry later.",
				detail,
				notifyType: "warning",
				quietAuto: true,
			};
		}

		if (
			includesAny(lower, [
				"cannot lock ref",
				"remote rejected",
				"fetch first",
				"non-fast-forward",
				"stale info",
			])
		) {
			return {
				status: "warning",
				icon: "⚠",
				label: "GitHub changed during sync",
				summary:
					"GitHub changed during sync. Retry will rebuild from the latest remote snapshot.",
				detail,
				notifyType: "warning",
				quietAuto: true,
			};
		}

		if (lower.includes("local sync server is not reachable")) {
			return {
				status: "warning",
				icon: "⚠",
				label: "Local sync server unavailable",
				summary:
					"Local sync server is not reachable. Start the helper server, then try again.",
				detail,
				notifyType: "warning",
				quietAuto: false,
			};
		}

		return {
			status: "failed",
			icon: "❌",
			label: "Two-way GitHub sync failed",
			summary: raw.slice(0, 180),
			detail,
			notifyType: "error",
			quietAuto: false,
		};
	}

	function shouldQuietFailure(trigger, cfg, failure) {
		return (
			cfg.quietAutoSyncFailures !== false &&
			isAutomaticTrigger(trigger) &&
			failure.quietAuto
		);
	}

	function sourceGraphStatus(result) {
		const output = cleanOutput(result);
		const match = output.match(/source graph git status: ([^\n]+)/);
		if (!match) {
			return {
				state: "unknown",
				icon: "⚪",
				label: "Original graph folder",
				detail: "The helper did not report the original folder Git status.",
			};
		}
		const value = match[1].trim();
		if (value === "clean") {
			return {
				state: "clean",
				icon: "✅",
				label: "Original graph folder",
				detail:
					"GitHub backup includes the current graph snapshot. The original folder Git working tree is clean.",
			};
		}
		if (value.startsWith("dirty")) {
			const tracked = (value.match(/tracked_changes=(\d+)/) || [])[1] || "0";
			const untracked = (value.match(/untracked=(\d+)/) || [])[1] || "0";
			const deleted = (value.match(/deleted=(\d+)/) || [])[1] || "0";
			return {
				state: "dirty",
				icon: "ℹ",
				label: "Original graph folder has local edits",
				detail: `Original graph Git status: ${tracked} tracked, ${untracked} untracked, ${deleted} deleted.`,
			};
		}
		return {
			state: "unknown",
			icon: "⚪",
			label: "Original graph folder",
			detail: `GitHub backup may still be complete. Original folder Git status: ${value}`,
		};
	}

	function rememberLog(status, result) {
		const output = cleanOutput(result);
		lastLog = `${status}\n${output || "No command output."}`.slice(0, 4000);
	}

	function rememberHistory(entry) {
		syncHistory.unshift(entry);
		if (syncHistory.length > 10) syncHistory.length = 10;
	}

	function escapeHtml(value) {
		return String(value == null ? "" : value)
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;");
	}

	function historyIcon(status) {
		if (status === "success") return "✅";
		if (status === "warning") return "⚠️";
		if (status === "failed") return "❌";
		return "•";
	}

	function menuActionHtml(action, label, icon, extraClass) {
		return (
			`<button data-on-click="${escapeHtml(action)}" class="github-auto-sync-menu-button ${escapeHtml(extraClass || "")}">` +
			`<span class="github-auto-sync-menu-icon">${escapeHtml(icon || "")}</span>` +
			`<span class="github-auto-sync-menu-copy">${escapeHtml(label)}</span>` +
			"</button>"
		);
	}

	function panelActionsHtml() {
		return [
			'<button data-on-click="githubAutoSyncMenu" class="github-auto-sync-text-button">Menu</button>',
			'<button data-on-click="githubAutoSyncNow" class="github-auto-sync-text-button primary">Sync now</button>',
			'<button data-on-click="githubAutoSyncClosePanel" class="github-auto-sync-text-button ghost">Close</button>',
		].join("");
	}

	function historyHtml(limit) {
		const items = syncHistory.slice(0, limit || 5);
		if (items.length === 0) {
			return '<div class="github-auto-sync-empty">No sync attempts in this Logseq session yet.</div>';
		}
		return items
			.map(
				(item) =>
					`<div class="github-auto-sync-history-row ${escapeHtml(item.status)}">` +
					`<span class="github-auto-sync-history-icon">${historyIcon(item.status)}</span>` +
					'<span class="github-auto-sync-history-body">' +
					`<strong>${escapeHtml(item.time)} · ${escapeHtml(item.trigger)}</strong>` +
					`<small>${escapeHtml(item.summary || item.status)}</small>` +
					"</span>" +
					"</div>",
			)
			.join("");
	}

	function statusRowsHtml() {
		return [
			'<div class="github-auto-sync-status-list">',
			'<div class="github-auto-sync-status-row">',
			`<span class="github-auto-sync-status-icon">${escapeHtml(statusPanel.sync.icon)}</span>`,
			'<span class="github-auto-sync-status-copy">',
			`<strong>${escapeHtml(statusPanel.sync.label)}</strong>`,
			`<small>${escapeHtml(statusPanel.sync.detail)}</small>`,
			"</span>",
			"</div>",
			"</div>",
		].join("");
	}

	function menuHtml() {
		return [
			'<section class="github-auto-sync-menu-list">',
			menuActionHtml("githubAutoSyncNow", "Sync now", "↻", "primary"),
			menuActionHtml("githubAutoSyncStatus", "Show status", "●"),
			menuActionHtml("githubAutoSyncShowHistory", "Recent history", "◷"),
			menuActionHtml("githubAutoSyncSettings", "Open settings", "⚙"),
			"</section>",
			'<p class="github-auto-sync-menu-note">',
			`<span>${escapeHtml(statusPanel.sync.icon)}</span>`,
			`<span>${escapeHtml(statusPanel.sync.label)}</span>`,
			"</p>",
		].join("");
	}

	function eventIsInsidePopover(event) {
		const selector = ".github-auto-sync-dropdown, .github-auto-sync-trigger";
		const path =
			typeof event?.composedPath === "function" ? event.composedPath() : [];
		if (
			path.some(
				(node) => typeof node?.matches === "function" && node.matches(selector),
			)
		) {
			return true;
		}

		const target = event?.target;
		return Boolean(
			target &&
				typeof target.closest === "function" &&
				target.closest(selector),
		);
	}

	function detachOutsideClick() {
		if (outsideClickDocument && outsideClickHandler) {
			outsideClickDocument.removeEventListener(
				"pointerdown",
				outsideClickHandler,
				true,
			);
		}
		outsideClickDocument = null;
		outsideClickHandler = null;
	}

	function attachOutsideClick() {
		detachOutsideClick();
		let hostDocument;
		try {
			hostDocument = window.parent?.document;
		} catch (_error) {
			hostDocument = null;
		}
		if (!hostDocument || typeof hostDocument.addEventListener !== "function")
			return;

		outsideClickHandler = (event) => {
			if (!popoverOpen || eventIsInsidePopover(event)) return;
			closePopover();
		};
		outsideClickDocument = hostDocument;
		hostDocument.addEventListener("pointerdown", outsideClickHandler, true);
	}

	function renderPopover(mode) {
		const view = mode || "menu";
		let body = menuHtml();
		let title = "GitHub Auto Sync";
		let footer = "";

		if (view === "status") {
			body = `<section><h2>Current status</h2>${statusRowsHtml()}</section>`;
			footer = `<footer>${panelActionsHtml()}</footer>`;
		} else if (view === "history") {
			title = "Sync history";
			body = `<section><h2>Recent GitHub Auto Sync history</h2>${historyHtml(10)}</section>`;
			footer = `<footer>${panelActionsHtml()}</footer>`;
		}

		const template =
			`<span class="github-auto-sync-dropdown github-auto-sync-dropdown-${escapeHtml(view)}">` +
			`<header><h1>${escapeHtml(title)}</h1><button data-on-click="githubAutoSyncClosePanel" aria-label="Close">×</button></header>` +
			body +
			footer +
			"</span>";

		renderToolbar(template);
		popoverOpen = true;
		attachOutsideClick();
	}

	function closePopover() {
		detachOutsideClick();
		if (!popoverOpen) return;
		popoverOpen = false;
		renderToolbar("");
	}

	function toolbarTemplate(dropdownHtml) {
		return (
			'<span class="github-auto-sync-toolbar">' +
			'<a class="button github-auto-sync-trigger" data-on-click="githubAutoSyncMenu" title="GitHub Auto Sync: status and actions">' +
			'<i class="ti ti-brand-github github-auto-sync-icon"></i>' +
			"</a>" +
			(dropdownHtml || "") +
			"</span>"
		);
	}

	function renderToolbar(dropdownHtml) {
		if (typeof logseq?.App?.registerUIItem !== "function") return;
		logseq.App.registerUIItem("toolbar", {
			key: toolbarKey,
			template: toolbarTemplate(dropdownHtml),
		});
	}

	function showHistory() {
		renderPopover("history");
	}

	function renderStatusPanel() {
		renderPopover("status");
	}

	function showMenu() {
		renderPopover("menu");
	}

	function showMenuForTrigger(trigger) {
		if (!isAutomaticTrigger(trigger)) showMenu();
	}

	async function runHelper(command, cfg, options) {
		const url = `${syncServerUrl(cfg)}/${command}`;
		let response;
		try {
			response = await fetch(url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ settings: cfg }),
			});
		} catch (error) {
			throw new Error(
				"Local sync server is not reachable. Start the Logseq GitHub Auto Sync server, then try again. " +
					(error && error.message ? error.message : error),
			);
		}

		const text = await response.text();
		let result;
		try {
			result = text ? JSON.parse(text) : {};
		} catch (_error) {
			result = { exitCode: response.ok ? 0 : 1, stdout: text, stderr: "" };
		}

		const exitCode = Number(
			result.exitCode != null ? result.exitCode : response.ok ? 0 : 1,
		);
		const normalized = {
			exitCode,
			stdout: String(result.stdout || ""),
			stderr: String(result.stderr || ""),
		};
		if (exitCode !== 0 && !(options && options.allowFailure)) {
			const output = core.redactGitOutput(
				normalized.stderr || normalized.stdout || `exit ${exitCode}`,
			);
			throw new Error(output);
		}
		return normalized;
	}

	async function syncNow(trigger) {
		if (syncPromise) {
			notify("GitHub Auto Sync is already running.", "warning");
			statusPanel.sync = {
				icon: "⚠",
				label: "Sync already running",
				detail: "Wait for the current helper run to finish.",
			};
			showMenuForTrigger(trigger);
			return;
		}

		const cfg = settings();
		if (!cfg.encryptedSync) {
			const summary =
				"Plain direct push is disabled for safety. Keep encryptedSync enabled.";
			notify(summary, "error");
			rememberHistory({
				time: new Date().toLocaleString(),
				trigger: trigger || "manual",
				status: "failed",
				summary,
			});
			statusPanel.sync = { icon: "❌", label: "Sync blocked", detail: summary };
			showMenuForTrigger(trigger);
			return;
		}
		if (!cfg.repoUrl) {
			const summary =
				"Set GitHub repo URL in GitHub Auto Sync settings before syncing.";
			notify(summary, "warning");
			rememberHistory({
				time: new Date().toLocaleString(),
				trigger: trigger || "manual",
				status: "warning",
				summary,
			});
			statusPanel.sync = {
				icon: "⚠",
				label: "Sync needs configuration",
				detail: summary,
			};
			showMenuForTrigger(trigger);
			api.showSettings();
			return;
		}

		syncPromise = (async () => {
			try {
				if (!isAutomaticTrigger(trigger)) {
					notify(
						`GitHub Auto Sync: Sync started (${trigger || "manual"}).`,
						"info",
					);
				}
				const result = await runHelper("sync", cfg);
				lastStatus = `Last encrypted sync: ${new Date().toLocaleString()} (${trigger || "manual"})`;
				rememberLog(lastStatus, result);
				const output = cleanOutput(result);
				const sourceStatus = sourceGraphStatus(result);
				const summary = syncSummary(result);
				statusPanel.sync = {
					icon: "✅",
					label: "Two-way GitHub sync complete",
					detail: syncSummary(result),
				};
				statusPanel.source = sourceStatus;
				rememberHistory({
					time: new Date().toLocaleString(),
					trigger: trigger || "manual",
					status: "success",
					summary,
				});
				notify(
					cfg.showDetailedLogs && output
						? `${syncSummary(result)}\n${output}`
						: syncSummary(result),
					"success",
				);
				showMenuForTrigger(trigger);
			} catch (error) {
				const failure = classifySyncFailure(error);
				const quietFailure = shouldQuietFailure(trigger, cfg, failure);
				lastStatus = `Last encrypted sync ${failure.status === "failed" ? "failed" : "warning"}: ${new Date().toLocaleString()}`;
				lastLog = `${lastStatus}\n${errorMessage(error)}`.slice(0, 4000);
				statusPanel.sync = {
					icon: failure.icon,
					label: failure.label,
					detail: failure.summary,
				};
				rememberHistory({
					time: new Date().toLocaleString(),
					trigger: trigger || "manual",
					status: failure.status,
					summary: failure.summary,
				});
				if (!quietFailure) {
					notify(
						cfg.showDetailedLogs && failure.detail
							? `${failure.summary}\n${failure.detail}`
							: failure.summary,
						failure.notifyType,
					);
					showMenuForTrigger(trigger);
				}
				throw error;
			} finally {
				syncPromise = null;
			}
		})();

		try {
			await syncPromise;
		} catch (_) {
			// Error already handled above
		}
	}

	async function showStatus() {
		renderStatusPanel();
		const cfg = settings();
		try {
			const result = await runHelper("scan", cfg, { allowFailure: true });
			const output = core
				.redactGitOutput(result.stdout || result.stderr || "No status output.")
				.trim();
			statusPanel.source = sourceGraphStatus(result);
			statusPanel.sync = {
				icon: result.exitCode === 0 ? "✅" : "⚠",
				label:
					result.exitCode === 0
						? "Encryption scan complete"
						: "Encryption scan needs attention",
				detail:
					result.exitCode === 0
						? "Helper status check completed."
						: output.slice(0, 240),
			};
			renderStatusPanel();
			notify(
				result.exitCode === 0
					? "GitHub Auto Sync status refreshed."
					: "GitHub Auto Sync status needs attention.",
				result.exitCode === 0 ? "success" : "warning",
			);
		} catch (error) {
			const detail = core
				.redactGitOutput(error && error.message ? error.message : error)
				.slice(0, 240);
			statusPanel.sync = {
				icon: "⚠",
				label: "Status check unavailable",
				detail,
			};
			renderStatusPanel();
			notify(detail, "warning");
		}
	}

	function showLastLog() {
		notify(lastLog, "info");
	}

	function reschedule() {
		// Clear existing timer first to prevent duplicates
		if (timerId !== null) {
			clearInterval(timerId);
			timerId = null;
		}

		const cfg = settings();
		if (cfg.autoSync && cfg.repoUrl) {
			const intervalMs = Math.max(
				60 * 1000,
				cfg.syncIntervalMinutes * 60 * 1000,
			);
			timerId = setInterval(() => {
				syncNow("timer").catch((error) =>
					console.error("GitHub Auto Sync timer failed", error),
				);
			}, intervalMs);
		}
	}

	async function main() {
		logseq.provideModel({
			githubAutoSyncNow() {
				syncNow("toolbar").catch((error) => console.error(error));
			},
			githubAutoSyncMenu() {
				showMenu();
			},
			githubAutoSyncStatus() {
				showStatus().catch((error) => console.error(error));
			},
			githubAutoSyncSettings() {
				if (typeof logseq.showSettingsUI === "function")
					logseq.showSettingsUI();
			},
			githubAutoSyncHistory() {
				showHistory();
			},
			githubAutoSyncShowHistory() {
				showHistory();
			},
			githubAutoSyncClosePanel() {
				closePopover();
			},
		});

		if (typeof logseq.provideStyle === "function") {
			logseq.provideStyle({
				key: "github-auto-sync-ui",
				style: `
          .github-auto-sync-toolbar {
            display: contents;
            position: relative;
          }
          .github-auto-sync-trigger {
            position: relative;
          }
          .github-auto-sync-icon {
            font-size: 18px;
          }
          .github-auto-sync-dropdown {
            box-sizing: border-box;
            position: fixed;
            top: 48px;
            right: 12px;
            z-index: 9999;
            width: 320px;
            max-width: calc(100vw - 24px);
            max-height: calc(100vh - 64px);
            overflow: auto;
            border: 1px solid var(--ls-border-color, rgba(120, 120, 120, .25));
            border-radius: 8px;
            background: var(--ls-primary-background-color, #fff);
            color: var(--ls-primary-text-color, #222);
            box-shadow: 0 14px 34px rgba(0, 0, 0, .18);
            padding: 12px;
            font-size: 13px;
            line-height: 1.35;
          }
          .github-auto-sync-dropdown header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            margin-bottom: 10px;
          }
          .github-auto-sync-dropdown h1,
          .github-auto-sync-dropdown h2 {
            margin: 0;
            font-size: 14px;
            font-weight: 650;
            letter-spacing: 0;
          }
          .github-auto-sync-dropdown h2 {
            margin-bottom: 8px;
            color: var(--ls-secondary-text-color, #5a5a5a);
          }
          .github-auto-sync-dropdown header button {
            border: 0;
            background: transparent;
            color: inherit;
            font-size: 20px;
            line-height: 1;
            padding: 0 2px;
            cursor: pointer;
          }
          .github-auto-sync-dropdown section {
            margin: 10px 0;
          }
          .github-auto-sync-menu-list,
          .github-auto-sync-status-list {
            display: grid;
            gap: 6px;
          }
          .github-auto-sync-menu-button,
          .github-auto-sync-status-row,
          .github-auto-sync-history-row {
            display: grid;
            grid-template-columns: 24px 1fr;
            gap: 8px;
            align-items: start;
            border: 1px solid var(--ls-border-color, rgba(120, 120, 120, .2));
            border-radius: 8px;
            padding: 8px;
          }
          .github-auto-sync-menu-button {
            width: 100%;
            background: var(--ls-secondary-background-color, #f5f5f5);
            color: inherit;
            text-align: left;
            cursor: pointer;
          }
          .github-auto-sync-menu-button.primary {
            border-color: var(--ls-link-text-color, #2563eb);
          }
          .github-auto-sync-menu-icon,
          .github-auto-sync-status-icon,
          .github-auto-sync-history-icon {
            text-align: center;
          }
          .github-auto-sync-menu-copy,
          .github-auto-sync-status-copy,
          .github-auto-sync-history-body {
            min-width: 0;
          }
          .github-auto-sync-menu-copy {
            line-height: 1.35;
          }
          .github-auto-sync-menu-button strong,
          .github-auto-sync-status-row strong,
          .github-auto-sync-history-row strong {
            display: block;
            line-height: 1.35;
          }
          .github-auto-sync-menu-button small,
          .github-auto-sync-status-row small,
          .github-auto-sync-history-row small,
          .github-auto-sync-empty {
            display: block;
            margin-top: 2px;
            color: var(--ls-secondary-text-color, #666);
            line-height: 1.35;
            white-space: normal;
            overflow-wrap: anywhere;
          }
          .github-auto-sync-menu-note {
            display: flex;
            align-items: center;
            gap: 6px;
            margin: 10px 0 0;
            color: var(--ls-secondary-text-color, #666);
            font-size: 12px;
          }
          .github-auto-sync-history-row {
            margin-bottom: 6px;
          }
          .github-auto-sync-dropdown footer {
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
            margin-top: 12px;
          }
          .github-auto-sync-text-button {
            border: 1px solid var(--ls-border-color, rgba(120, 120, 120, .3));
            border-radius: 6px;
            background: var(--ls-secondary-background-color, #f5f5f5);
            color: inherit;
            padding: 6px 9px;
            cursor: pointer;
          }
          .github-auto-sync-text-button.primary {
            background: var(--ls-link-text-color, #2563eb);
            border-color: var(--ls-link-text-color, #2563eb);
            color: #fff;
          }
          .github-auto-sync-text-button.ghost {
            margin-left: auto;
          }
        `,
			});
		}

		if (typeof logseq.hideMainUI === "function") {
			logseq.hideMainUI({ restoreEditingCursor: false });
		}

		renderToolbar("");

		logseq.App.registerCommandPalette(
			{
				key: "github-auto-sync-now",
				label: "GitHub Auto Sync: encrypted sync now",
			},
			() => syncNow("palette").catch((error) => console.error(error)),
		);
		logseq.App.registerCommandPalette(
			{
				key: "github-auto-sync-status",
				label: "GitHub Auto Sync: show encryption status",
			},
			() => showStatus().catch((error) => console.error(error)),
		);
		logseq.App.registerCommandPalette(
			{
				key: "github-auto-sync-last-log",
				label: "GitHub Auto Sync: show last sync log",
			},
			() => showLastLog(),
		);
		logseq.App.registerCommandPalette(
			{
				key: "github-auto-sync-history",
				label: "GitHub Auto Sync: show recent sync history",
			},
			() => showHistory(),
		);
		logseq.App.registerCommandPalette(
			{
				key: "github-auto-sync-settings",
				label: "GitHub Auto Sync: open settings",
			},
			() => {
				if (typeof logseq.showSettingsUI === "function")
					logseq.showSettingsUI();
			},
		);

		if (typeof logseq.onSettingsChanged === "function")
			logseq.onSettingsChanged(() => reschedule());
		if (typeof logseq.beforeunload === "function") {
			logseq.beforeunload(async () => {
				detachOutsideClick();
				const cfg = settings();
				if (cfg.syncOnShutdown && cfg.repoUrl) await syncNow("shutdown");
			});
		}

		reschedule();
		const cfg = settings();
		if (cfg.syncOnStart && cfg.repoUrl) {
			setTimeout(
				() => syncNow("startup").catch((error) => console.error(error)),
				5000,
			);
		}

		notify(
			"GitHub Auto Sync loaded with encrypted two-way sync enabled.",
			"success",
		);
	}

	logseq.useSettingsSchema(settingsSchema);
	logseq
		.ready(main)
		.catch((error) => console.error("GitHub Auto Sync failed to start", error));
})();
