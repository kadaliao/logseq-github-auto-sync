const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const HASH_CHUNK_BYTES = 1024 * 1024;

function relativePath(root, file) {
	return path.relative(root, file).split(path.sep).join("/");
}

function hashRegularFile(file) {
	const hash = crypto.createHash("sha256");
	const fd = fs.openSync(file, "r");
	const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
	try {
		let offset = 0;
		while (true) {
			const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, offset);
			if (bytesRead === 0) break;
			hash.update(buffer.subarray(0, bytesRead));
			offset += bytesRead;
		}
	} finally {
		fs.closeSync(fd);
	}
	return hash.digest("hex");
}

function entryFor(file) {
	const stat = fs.lstatSync(file);
	const mode = stat.mode & 0o777;
	if (stat.isSymbolicLink()) {
		const target = fs.readlinkSync(file);
		return {
			type: "symlink",
			hash: crypto.createHash("sha256").update(target).digest("hex"),
			mode,
			size: Buffer.byteLength(target),
		};
	}
	if (!stat.isFile()) return null;
	return {
		type: "file",
		hash: hashRegularFile(file),
		mode,
		size: stat.size,
	};
}

function createManifest(root, options = {}) {
	const excludedRoots = new Set(
		options.excludedRoots || [".git", ".logseq-github-auto-sync"],
	);
	const ignoredPaths = options.ignoredPaths || new Set();
	const files = {};
	if (!fs.existsSync(root)) return files;

	const stack = [root];
	while (stack.length > 0) {
		const current = stack.pop();
		for (const dirent of fs.readdirSync(current, { withFileTypes: true })) {
			const full = path.join(current, dirent.name);
			const rel = relativePath(root, full);
			if (!rel.includes("/") && excludedRoots.has(rel)) continue;
			if (ignoredPaths.has(rel)) continue;
			if (dirent.isDirectory()) {
				stack.push(full);
				continue;
			}
			const entry = entryFor(full);
			if (entry) files[rel] = entry;
		}
	}
	return files;
}

function entriesEqual(left, right) {
	if (!left || !right) return !left && !right;
	if (left.type !== right.type || left.hash !== right.hash) return false;
	if (left.type !== "file") return true;
	return Boolean(left.mode & 0o111) === Boolean(right.mode & 0o111);
}

function planThreeWayMerge(baseFiles, localFiles, remoteFiles) {
	const paths = new Set([
		...Object.keys(baseFiles || {}),
		...Object.keys(localFiles || {}),
		...Object.keys(remoteFiles || {}),
	]);
	const plan = [];

	for (const rel of Array.from(paths).sort()) {
		const base = (baseFiles || {})[rel] || null;
		const local = (localFiles || {})[rel] || null;
		const remote = (remoteFiles || {})[rel] || null;

		if (entriesEqual(local, remote)) {
			plan.push({ path: rel, action: "keep-local", base, local, remote });
		} else if (entriesEqual(local, base)) {
			plan.push({ path: rel, action: "take-remote", base, local, remote });
		} else if (entriesEqual(remote, base)) {
			plan.push({ path: rel, action: "keep-local", base, local, remote });
		} else {
			plan.push({ path: rel, action: "merge", base, local, remote });
		}
	}
	return plan;
}

function manifestMatches(left, right) {
	const leftPaths = Object.keys(left || {}).sort();
	const rightPaths = Object.keys(right || {}).sort();
	if (leftPaths.length !== rightPaths.length) return false;
	return leftPaths.every(
		(rel, index) =>
			rel === rightPaths[index] && entriesEqual(left[rel], right[rel]),
	);
}

function deletionRisk(beforeFiles, afterFiles) {
  const beforePaths = Object.keys(beforeFiles || {});
  const deletedPaths = beforePaths.filter((rel) => !(afterFiles || {})[rel]);
  const beforeCount = beforePaths.length;
  const deletedCount = deletedPaths.length;
  const deletedRatio = beforeCount === 0 ? 0 : deletedCount / beforeCount;
  const blocked =
    deletedCount >= 100 ||
    (beforeCount >= 20 && deletedCount >= 10 && deletedRatio >= 0.25) ||
    (beforeCount >= 5 && deletedCount >= 3 && deletedRatio >= 0.5);
  return { blocked, beforeCount, deletedCount, deletedRatio, deletedPaths };
}

function isMergeableText(file, entry, maxBytes = 20 * 1024 * 1024) {
	if (
		!entry ||
		entry.type !== "file" ||
		entry.size > maxBytes ||
		!fs.existsSync(file)
	)
		return false;
	const fd = fs.openSync(file, "r");
	const buffer = Buffer.alloc(Math.min(4096, Math.max(1, entry.size)));
	try {
		const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
		return !buffer.subarray(0, bytesRead).includes(0);
	} finally {
		fs.closeSync(fd);
	}
}

module.exports = {
	createManifest,
	deletionRisk,
	entriesEqual,
	entryFor,
	isMergeableText,
	manifestMatches,
	planThreeWayMerge,
	relativePath,
};
