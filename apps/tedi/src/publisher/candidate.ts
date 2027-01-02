/** Pure rules for a saved commit; nothing here trusts what the tedi's computer said. */

import { publisherSession } from "./container-scripts";

export const MAX_COMMITS = 10;
export const MAX_FILES = 40;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_PACK_BASE64 = 600 * 1024;

/** Paths only a runner may publish, on top of the cloud computer's own list. */
export const PUBLISHER_PROTECTED_PATHS = /^scripts\//;

export interface CandidateFile {
	path: string;
	/** Git mode of the new entry; "000000" for a deletion. */
	mode: string;
	/** UTF-8 text of the new entry; null for a deletion or a binary file. */
	content: string | null;
	binary: boolean;
}

export interface CandidateCommit {
	sha: string;
	parents: number;
	message: string;
	author: string;
	/** Work-Item values Git itself reads from the trailer block. */
	workItems: string[];
}

export interface Candidate {
	main: string;
	head: string;
	tree: string;
	/** Base64 Git pack holding what `head` adds to `main`. */
	pack: string;
	commits: CandidateCommit[];
	files: CandidateFile[];
}

/** The reason this change goes to a runner, or null when the checks may run. */
export function refuseCandidate(
	candidate: Candidate,
	workItemId: string,
	attemptId: string,
	protectedPattern: string,
): string | null {
	const { commits, files } = candidate;
	if (!commits.length || commits.length > MAX_COMMITS)
		return "The change has no commit or too many commits.";
	if (!files.length || files.length > MAX_FILES)
		return "The change touches no file or too many files.";
	if (candidate.pack.length > MAX_PACK_BASE64)
		return "The change is too large.";
	for (const commit of commits) {
		if (commit.parents !== 1) return "The change contains a merge commit.";
		const named = [...commit.message.matchAll(/^work-item:[ \t]*(.*)$/gim)].map(
			(match) => match[1]!.trim(),
		);
		if (
			commit.workItems.length !== 1 ||
			commit.workItems[0] !== workItemId ||
			named.length !== 1 ||
			named[0] !== workItemId
		)
			return "Every commit needs exactly one Work-Item trailer naming this Work Item.";
		const sessions = [
			...commit.message.matchAll(/^agent-session:[ \t]*(.*)$/gim),
		].map((match) => match[1]!.trim());
		if (sessions.length !== 1 || sessions[0] !== publisherSession(attemptId))
			return "A commit names an Agent-Session that is not this Attempt.";
		if (/^ops-overlay:/im.test(commit.message))
			return "The change needs an ops overlay.";
	}
	const protectedPaths = new RegExp(protectedPattern);
	for (const file of files) {
		if (
			protectedPaths.test(file.path) ||
			PUBLISHER_PROTECTED_PATHS.test(file.path)
		)
			return "The change touches a protected path.";
		if (!["100644", "100755", "000000"].includes(file.mode))
			return "The change adds a link or submodule.";
		if (file.binary || (file.mode !== "000000" && file.content === null))
			return "The change contains a file the private scan cannot read.";
	}
	return null;
}

/**
 * The bundle inside the saved Work comments. Only base64 lines between the
 * heredoc markers are read, in part order; no comment text is ever executed.
 */
export function savedBundle(bodies: readonly string[]): string | null {
	const lines: string[] = [];
	for (const body of bodies) {
		const match = /<<'COMMIT'\n([\s\S]*?)\nCOMMIT\n/.exec(body);
		if (!match) return null;
		lines.push(...match[1]!.split("\n"));
	}
	const bundle = lines.join("");
	return /^[A-Za-z0-9+/]+=*$/.test(bundle) ? bundle : null;
}
