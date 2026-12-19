import {
	actorOf,
	type AttributionTier,
	type CommitAttribution,
	readCommitTrailers,
} from "./neighbour-attribution";
import { type GitRunner, resolveScan, type Scan } from "./neighbour-git";

interface Commits extends CommitAttribution {
	items: Map<string, string>;
	files: Map<string, Set<string>>;
}

export interface NeighbourRow {
	session: string;
	tier: AttributionTier;
	commits: number;
	workItems: string[];
	paths: string[];
}

// Use fromCharCode so the formatter cannot introduce invisible literal bytes.
const FIELD = String.fromCharCode(31); // US, unit separator
const RECORD = String.fromCharCode(30); // RS, record separator
const COMMIT_MARK = String.fromCharCode(2); // STX, commit header marker

/**
 * Read bodies and filenames separately: `git log --name-only` interleaves
 * them, so a path-like line in a commit message could be counted as a file.
 */
export function readCommits(
	run: GitRunner,
	hours: number,
	scan: Scan = resolveScan(run),
): Commits {
	const since = `--since=${hours}.hours`;
	if (scan.revs.length === 0)
		return {
			sessions: new Map(),
			items: new Map(),
			files: new Map(),
			coAuthors: new Map(),
			authors: new Map(),
		};
	const bodies = run([
		"log",
		since,
		`--pretty=format:%H${FIELD}%b${RECORD}`,
		...scan.revs,
	]);
	const sessions = new Map<string, string>();
	const items = new Map<string, string>();
	const coAuthors = new Map<string, string>();
	const authors = new Map<string, string>();
	for (const record of bodies.split(RECORD)) {
		const trimmed = record.trim();
		if (!trimmed) continue;
		const [sha, body = ""] = trimmed.split(FIELD);
		if (!sha) continue;
		const { session, item, coAuthor } = readCommitTrailers(body);
		if (session) sessions.set(sha.trim(), session);
		if (item) items.set(sha.trim(), item);
		if (coAuthor) coAuthors.set(sha.trim(), coAuthor);
	}

	// The author distinguishes two people using the same harness in the fallback tier.
	const authored = run([
		"log",
		since,
		`--pretty=format:%H${FIELD}%ae`,
		...scan.revs,
	]);
	for (const line of authored.split("\n")) {
		const [sha, email = ""] = line.trim().split(FIELD);
		if (sha) authors.set(sha.trim(), email.trim());
	}

	const named = run([
		"log",
		since,
		`--pretty=format:${COMMIT_MARK}%H`,
		"--name-only",
		...scan.revs,
	]);
	const files = new Map<string, Set<string>>();
	let current = "";
	for (const line of named.split("\n")) {
		if (line.startsWith(COMMIT_MARK)) {
			current = line.slice(1).trim();
			continue;
		}
		const path = line.trim();
		if (!current || !path) continue;
		if (!files.has(current)) files.set(current, new Set());
		files.get(current)!.add(path);
	}
	return { sessions, items, files, coAuthors, authors };
}

/** A path is in scope when it equals, or sits under, one of the given paths. */
function overlaps(path: string, scope: string[]): boolean {
	if (scope.length === 0) return true;
	return scope.some(
		(entry) =>
			path === entry ||
			path.startsWith(entry.endsWith("/") ? entry : `${entry}/`),
	);
}

export function buildReport(
	commits: Commits,
	scope: string[],
	mySession: string,
): NeighbourRow[] {
	const { items, files } = commits;
	const neighbours = new Map<
		string,
		{
			commits: (string | null)[];
			paths: Set<string>;
			label: string;
			tier: AttributionTier;
		}
	>();
	for (const [sha, paths] of files) {
		const actor = actorOf(sha, commits);
		if (!actor) continue;
		const session = actor.id;
		if (session === mySession) continue;
		const hits = [...paths].filter((path) => overlaps(path, scope));
		if (hits.length === 0) continue;
		if (!neighbours.has(session))
			neighbours.set(session, {
				commits: [],
				paths: new Set(),
				label: actor.label,
				tier: actor.tier,
			});
		const row = neighbours.get(session)!;
		row.commits.push(items.get(sha) ?? null);
		for (const hit of hits) row.paths.add(hit);
	}
	return [...neighbours.values()]
		.map((row) => ({
			session: row.label,
			tier: row.tier,
			commits: row.commits.length,
			workItems: [
				...new Set(row.commits.filter((id): id is string => Boolean(id))),
			],
			paths: [...row.paths].sort(),
		}))
		.sort((a, b) => b.paths.length - a.paths.length);
}

/** Distinguish no attribution in the scanned history from no matching rows. */
export function attributedCommitCount(commits: Commits): number {
	let n = 0;
	for (const sha of commits.files.keys()) if (actorOf(sha, commits)) n += 1;
	return n;
}
