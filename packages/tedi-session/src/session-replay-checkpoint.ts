import type { SessionEntry } from "./session-branch";
import type { TediSessionReplayCheckpoint } from "./session-harness";

async function sha256Fingerprint(value: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(value),
	);
	return `sha256:${Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("")}`;
}

/** Fingerprint the compacted ledger span within the replay contract's ref limit. */
export async function buildReplayCheckpoint(
	entries: ReadonlyArray<SessionEntry>,
	coveredThroughEntryId: string,
): Promise<TediSessionReplayCheckpoint> {
	// The replay contract accepts up to 200 source refs. Keep those nearest
	// the boundary and hash one body at a time, including on repeat passes.
	const messages = entries.filter((entry) => entry.type === "message");
	const contextSources = [];
	for (const entry of messages.slice(-200)) {
		contextSources.push({
			id: entry.id,
			kind: "session_message",
			fingerprint: await sha256Fingerprint(
				JSON.stringify({
					id: entry.id,
					role: entry.role,
					content: entry.content,
					ts: entry.ts,
				}),
			),
		});
	}
	const body = {
		version: 1 as const,
		coveredThroughEntryId,
		capabilityBindings: [],
		artifactRevisions: [],
		pendingApprovals: [],
		workReferences: [],
		toolResultDependencies: [],
		contextSources,
		truncated: messages.length > contextSources.length,
	};
	return {
		...body,
		checkpointDigest: await sha256Fingerprint(JSON.stringify(body)),
	};
}
