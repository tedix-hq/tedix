import {
	type ClassifiedCommit,
	type CommitRecord,
	type ConventionalSubject,
	SHORT_SHA_LENGTH,
	classifyCommit,
} from "./release-commits.ts";

export const DEFAULT_REPOSITORY_URL = "https://github.com/tedix-hq/tedix";

/** Types collapsed into one "internal" count line unless --full is passed. */
const COLLAPSED_TYPES = ["docs", "test", "chore"] as const;

interface ReleaseNotesOptions {
	/** Human version label for the H1 (e.g. the tag name). Never a date. */
	version: string;
	from: string;
	to: string;
	full?: boolean;
	repositoryUrl?: string;
}

function commitLink(sha: string, repositoryUrl: string): string {
	return `[${sha.slice(0, SHORT_SHA_LENGTH)}](${repositoryUrl}/commit/${sha})`;
}

function entryLine(
	classified: ClassifiedCommit,
	repositoryUrl: string,
	withType: boolean,
): string {
	const link = commitLink(classified.record.sha, repositoryUrl);
	const conventional = classified.conventional;
	if (!conventional) return `- ${classified.record.subject} (${link})`;
	const scope = conventional.scopes.join(",");
	const label = withType
		? `${conventional.type}${scope ? `(${scope})` : ""}${conventional.bang ? "!" : ""}`
		: scope;
	const prefix = label ? `**${label}:** ` : "";
	return `- ${prefix}${conventional.description} (${link})`;
}

/**
 * Deterministic section ordering: scope ascending (scopeless last), input
 * order as the tie-breaker; when `byType` is set, type name sorts first.
 */
function sortEntries(
	entries: ClassifiedCommit[],
	byType: boolean,
): ClassifiedCommit[] {
	return entries
		.map((entry, index) => ({ entry, index }))
		.sort((a, b) => {
			const left = a.entry.conventional as ConventionalSubject;
			const right = b.entry.conventional as ConventionalSubject;
			if (byType && left.type !== right.type)
				return left.type < right.type ? -1 : 1;
			const leftScope = left.scopes.join(",");
			const rightScope = right.scopes.join(",");
			if (leftScope !== rightScope) {
				if (leftScope === "") return 1;
				if (rightScope === "") return -1;
				return leftScope < rightScope ? -1 : 1;
			}
			return a.index - b.index;
		})
		.map(({ entry }) => entry);
}

/** Identical inputs produce byte-identical Markdown; the version is an input. */
export function renderReleaseNotes(
	records: CommitRecord[],
	options: ReleaseNotesOptions,
): string {
	const repositoryUrl = options.repositoryUrl ?? DEFAULT_REPOSITORY_URL;
	const classified = records.map(classifyCommit);
	const lines: string[] = [];
	const pushSection = (title: string, rows: string[]): void => {
		if (rows.length === 0) return;
		lines.push(`## ${title}`, "", ...rows, "");
	};

	lines.push(`# Tedix ${options.version}`, "");
	lines.push(
		`Commit range: \`${options.from}..${options.to}\` — ${records.length} commit${records.length === 1 ? "" : "s"}.`,
		"",
	);
	if (records.length === 0) {
		lines.push("No commits in range.", "");
		return lines.join("\n");
	}

	const conventional = classified.filter(
		(entry) => entry.conventional !== null,
	);
	const unclassified = classified.filter(
		(entry) => entry.conventional === null,
	);
	const ofType = (type: string): ClassifiedCommit[] =>
		conventional.filter(
			(entry) => (entry.conventional as ConventionalSubject).type === type,
		);
	const collapsedTypes = new Set<string>(COLLAPSED_TYPES);
	const primaryTypes = new Set(["feat", "fix", "perf"]);

	pushSection(
		"Breaking changes",
		sortEntries(
			conventional.filter((entry) => entry.breaking),
			true,
		).flatMap((entry) => [
			entryLine(entry, repositoryUrl, true),
			...entry.breakingNotes.map((note) => `  - ${note}`),
		]),
	);

	const typedSections: Array<[string, string]> = [
		["feat", "Features"],
		["fix", "Fixes"],
		["perf", "Performance"],
	];
	for (const [type, title] of typedSections) {
		pushSection(
			title,
			sortEntries(ofType(type), false).map((entry) =>
				entryLine(entry, repositoryUrl, false),
			),
		);
	}

	pushSection(
		"Other changes",
		sortEntries(
			conventional.filter((entry) => {
				const type = (entry.conventional as ConventionalSubject).type;
				return !primaryTypes.has(type) && !collapsedTypes.has(type);
			}),
			true,
		).map((entry) => entryLine(entry, repositoryUrl, true)),
	);

	if (options.full) {
		const collapsedSections: Array<[string, string]> = [
			["docs", "Documentation"],
			["test", "Tests"],
			["chore", "Chores"],
		];
		for (const [type, title] of collapsedSections) {
			pushSection(
				title,
				sortEntries(ofType(type), false).map((entry) =>
					entryLine(entry, repositoryUrl, false),
				),
			);
		}
	} else {
		const internal = conventional.filter((entry) =>
			collapsedTypes.has((entry.conventional as ConventionalSubject).type),
		).length;
		if (internal > 0) {
			lines.push(
				`_${internal} internal commit${internal === 1 ? "" : "s"} (docs, test, chore) not listed — rerun with \`--full\` to include them._`,
				"",
			);
		}
	}

	const contract = classified.filter(
		(entry) => entry.contractSurfaces.length > 0,
	);
	pushSection(
		"Contracts and compatibility",
		contract.length > 0
			? contract.map(
					(entry) =>
						`- ${entry.record.subject} (${commitLink(entry.record.sha, repositoryUrl)}) — ${entry.contractSurfaces
							.map((surface) => `\`${surface.replace(/\/$/, "")}\``)
							.join(", ")}`,
				)
			: [
					"No commits in this range touched `packages/api-contract` or `packages/db/src/schema`.",
				],
	);

	pushSection(
		"Unclassified commits",
		unclassified.map((entry) => entryLine(entry, repositoryUrl, false)),
	);

	return lines.join("\n");
}
