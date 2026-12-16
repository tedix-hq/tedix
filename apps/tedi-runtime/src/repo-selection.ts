import type { RepoBlobRef } from "./repo-api";
import {
	REPO_SELECTION_BREAKDOWN_LIMIT,
	type RepoSelectionSummary,
	RepoUnsafeRefError,
} from "./repo-errors";

/** Normalize a caller path selector: no leading `./` or trailing slashes. */
function normalizeSelector(selector: string): string {
	return selector.trim().replace(/^\.\//, "").replace(/\/+$/, "");
}

/**
 * True when `filePath` is the selected file or lies under the selected
 * directory. Matching is per path segment, so `apps` never selects `apps-old/`.
 */
export function repoPathSelected(filePath: string, selector: string): boolean {
	const normalized = normalizeSelector(selector);
	if (!normalized) return true;
	return filePath === normalized || filePath.startsWith(`${normalized}/`);
}

/** Measure a selection from blob metadata (no contents). */
export function summarizeRepoSelection(
	blobs: RepoBlobRef[],
	paths: string[],
): RepoSelectionSummary {
	const perPath = paths.map((path) => ({
		path: normalizeSelector(path),
		fileCount: 0,
		bytes: 0,
	}));
	let totalBytes = 0;
	for (const blob of blobs) {
		totalBytes += blob.size;
		for (const entry of perPath) {
			if (!repoPathSelected(blob.path, entry.path)) continue;
			entry.fileCount++;
			entry.bytes += blob.size;
		}
	}
	return {
		fileCount: blobs.length,
		totalBytes,
		paths: perPath
			.sort((a, b) => b.bytes - a.bytes || b.fileCount - a.fileCount)
			.slice(0, REPO_SELECTION_BREAKDOWN_LIMIT),
	};
}

// ── URL-safety helpers ────────────────────────────────────────────────────────

/**
 * Encode a single path segment that must never contain '/'.
 * Rejects '', '.', '..', or any '/' — throws RepoUnsafeRefError.
 */
export function encodeSegment(s: string): string {
	if (s === "" || s === "." || s === ".." || s.includes("/")) {
		throw new RepoUnsafeRefError(s);
	}
	return encodeURIComponent(s);
}

/**
 * Encode a slash-delimited ref or file path.
 * Each '/' segment must be non-empty and must not be '.' or '..'.
 * Throws RepoUnsafeRefError on any bad segment.
 */
export function encodePathish(s: string): string {
	const segments = s.split("/");
	for (const seg of segments) {
		if (seg === "" || seg === "." || seg === "..") {
			throw new RepoUnsafeRefError(s);
		}
	}
	return segments.map(encodeURIComponent).join("/");
}
