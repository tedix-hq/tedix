import { spawnSync } from "node:child_process";
import { detachedGitEnv } from "../oss/git-env.ts";

/**
 * Commits touching these stable-contract surfaces are compatibility-relevant
 * and always listed explicitly.
 */
const CONTRACT_SURFACES = [
	"packages/api-contract/",
	"packages/db/src/schema/",
] as const;

/** Stable sentinel for a first release with no earlier version tag. */
const INITIAL_HISTORY_REF = "<initial>";

export const SHORT_SHA_LENGTH = 9;

export interface CommitRecord {
	sha: string;
	subject: string;
	body: string;
	files: string[];
}

export interface ConventionalSubject {
	type: string;
	scopes: string[];
	bang: boolean;
	description: string;
}

export interface ClassifiedCommit {
	record: CommitRecord;
	conventional: ConventionalSubject | null;
	breaking: boolean;
	breakingNotes: string[];
	contractSurfaces: string[];
}

interface CheckOffender {
	sha: string;
	subject: string;
	reason: string;
}

interface CheckResult {
	ok: boolean;
	offenders: CheckOffender[];
}

/**
 * The one conventional-commit subject grammar:
 *
 *   type(scope)!: description
 *
 * - type: lowercase word ([a-z][a-z0-9]*)
 * - scope: optional, parenthesized, no whitespace/parens; commas allowed for
 *   multi-scope commits (`feat(mcp,cli): ...`)
 * - "!": optional breaking marker after type/scope
 * - ": " separator, then a non-empty description
 */
const SUBJECT_GRAMMAR =
	/^(?<type>[a-z][a-z0-9]*)(?:\((?<scope>[^()\s]+)\))?(?<bang>!)?: (?<description>\S.*)$/;

function parseSubject(subject: string): ConventionalSubject | null {
	const match = SUBJECT_GRAMMAR.exec(subject);
	if (!match?.groups) return null;
	const { type, scope, bang, description } = match.groups;
	return {
		type: type as string,
		scopes: scope
			? scope
					.split(",")
					.map((part) => part.trim())
					.filter(Boolean)
			: [],
		bang: bang === "!",
		description: (description as string).trim(),
	};
}

/**
 * Breaking-change notes from a commit body: lines that start with
 * `BREAKING CHANGE:` / `BREAKING-CHANGE:` (or a bare leading `BREAKING`).
 * Mid-line mentions of the word do not count.
 */
function breakingNotes(body: string): string[] {
	return body
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => /^BREAKING(?:[- ]CHANGE)?\b/.test(line));
}

export function classifyCommit(record: CommitRecord): ClassifiedCommit {
	const conventional = parseSubject(record.subject);
	const notes = breakingNotes(record.body);
	return {
		record,
		conventional,
		breaking: (conventional?.bang ?? false) || notes.length > 0,
		breakingNotes: notes,
		contractSurfaces: CONTRACT_SURFACES.filter((surface) =>
			record.files.some((file) => file.startsWith(surface)),
		),
	};
}

export function checkCommits(records: CommitRecord[]): CheckResult {
	const offenders = records
		.filter((record) => parseSubject(record.subject) === null)
		.map((record) => ({
			sha: record.sha,
			subject: record.subject,
			reason: "subject does not match `type(scope)!: description`",
		}));
	return { ok: offenders.length === 0, offenders };
}

const RECORD_START = "\u001d";
const FIELD_SEPARATOR = "\u001f";
const META_END = "\u001e";

function gitText(repositoryRoot: string, args: string[]): string {
	const result = spawnSync("git", args, {
		cwd: repositoryRoot,
		encoding: "utf8",
		env: detachedGitEnv(),
		maxBuffer: 256 * 1024 * 1024,
	});
	if (result.status !== 0)
		throw new Error(
			`git ${args.join(" ")} failed: ${result.stderr?.trim() ?? "unknown error"}`,
		);
	return result.stdout;
}

/**
 * Read `${from}..${to}` as structured commit records. Merge commits are
 * excluded: they are git plumbing, not conventional changes. Control-char
 * delimiters keep multi-line bodies unambiguous without ad hoc splitting.
 */
export function readCommitRange(
	repositoryRoot: string,
	from: string,
	to: string,
): CommitRecord[] {
	const range = from === INITIAL_HISTORY_REF ? to : `${from}..${to}`;
	const raw = gitText(repositoryRoot, [
		"log",
		"--no-merges",
		"--name-only",
		`--format=${RECORD_START}%H${FIELD_SEPARATOR}%s${FIELD_SEPARATOR}%b${META_END}`,
		range,
	]);
	return raw
		.split(RECORD_START)
		.filter((chunk) => chunk.length > 0)
		.map((chunk) => {
			const [meta, fileBlock] = chunk.split(META_END);
			const [sha, subject, body] = (meta as string).split(FIELD_SEPARATOR);
			return {
				sha: (sha as string).trim(),
				subject: (subject ?? "").trim(),
				body: (body ?? "").trim(),
				files: (fileBlock ?? "")
					.split("\n")
					.map((line) => line.trim())
					.filter(Boolean),
			};
		});
}

/**
 * Default --from: the most recent v* tag reachable from --to. When --to is
 * itself the tagged commit, step back one tag so a tag build gets
 * "previous tag .. this tag" instead of an empty range. A repository with no
 * earlier v* tag uses INITIAL_HISTORY_REF so its root commit is included in
 * the first release notes.
 */
export function defaultFromRef(repositoryRoot: string, to: string): string {
	const toCommit = gitText(repositoryRoot, [
		"rev-parse",
		"--verify",
		`${to}^{commit}`,
	]).trim();
	let described: string;
	try {
		described = gitText(repositoryRoot, [
			"describe",
			"--tags",
			"--abbrev=0",
			"--match",
			"v*",
			toCommit,
		]).trim();
	} catch {
		return INITIAL_HISTORY_REF;
	}
	const describedCommit = gitText(repositoryRoot, [
		"rev-parse",
		"--verify",
		`${described}^{commit}`,
	]).trim();
	if (describedCommit !== toCommit) return described;
	try {
		return gitText(repositoryRoot, [
			"describe",
			"--tags",
			"--abbrev=0",
			"--match",
			"v*",
			`${toCommit}^`,
		]).trim();
	} catch {
		return INITIAL_HISTORY_REF;
	}
}
