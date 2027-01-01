import type { WorkspaceFileStanding } from "../schemas/workspace-file-standing";

type Version = Pick<
	WorkspaceFileStanding,
	"outputId" | "revisionId" | "revision" | "title"
>;
type Evidence = WorkspaceFileStanding["evidence"];
const fields = [
	"source series",
	"effective from",
	"valid through",
	"replaces",
	"replaced by",
] as const;
type Field = (typeof fields)[number];

function readDeclarations({ text, ...version }: Version & { text: string }) {
	const values = new Map<Field, string>();
	const evidence: Evidence = [];
	let invalid = false;
	for (const line of text.split("\n")) {
		const match =
			/^\s*(source series|effective from|valid through|replaces|replaced by):\s*(.*?)\s*$/i.exec(
				line,
			);
		if (!match) continue;
		const key = match[1]!.toLowerCase() as Field;
		const value = match[2]!;
		if (!value || value.length > 255 || values.has(key)) invalid = true;
		values.set(key, value);
		if (evidence.length < fields.length)
			evidence.push({ ...version, quote: line.trim().slice(0, 300) });
	}
	const from = values.get("effective from");
	const through = values.get("valid through");
	const isDate = (value: string) =>
		/^\d{4}-\d{2}-\d{2}$/.test(value) &&
		new Date(value).toJSON()?.slice(0, 10) === value;
	if (
		(from !== undefined && !isDate(from)) ||
		(through !== undefined && !isDate(through)) ||
		(from && through && from > through)
	)
		invalid = true;
	return {
		version,
		evidence,
		invalid,
		from,
		through,
		series: values.get("source series")?.toLowerCase(),
		replaces: values.get("replaces"),
		replacedBy: values.get("replaced by"),
	};
}

/** Interpret explicit statements about this workspace's current upload revisions. */
export function workspaceFileStanding(
	versions: readonly (Version & { text: string })[],
	today: string,
): WorkspaceFileStanding[] {
	const files = versions.map(readDeclarations);
	const byTitle = Map.groupBy(files, ({ version }) => version.title);
	const bySeries = Map.groupBy(files, ({ series }) => series);
	const named = (title: string | undefined) => {
		const matches = title ? byTitle.get(title) : undefined;
		return matches?.length === 1 ? matches[0] : undefined;
	};
	const successor = new Map<
		(typeof files)[number],
		Set<(typeof files)[number]>
	>();
	const predecessor = new Map<
		(typeof files)[number],
		Set<(typeof files)[number]>
	>();
	const unresolved = new Set<(typeof files)[number]>();
	const relate = (
		older: (typeof files)[number] | undefined,
		newer: (typeof files)[number] | undefined,
	) => {
		if (
			!older ||
			!newer ||
			older === newer ||
			(older.series && newer.series && older.series !== newer.series)
		) {
			if (older) unresolved.add(older);
			if (newer) unresolved.add(newer);
			return;
		}
		const next = successor.get(older) ?? new Set();
		next.add(newer);
		successor.set(older, next);
		const previous = predecessor.get(newer) ?? new Set();
		previous.add(older);
		predecessor.set(newer, previous);
	};
	for (const file of files) {
		if (file.replaces !== undefined) relate(named(file.replaces), file);
		if (file.replacedBy !== undefined) relate(file, named(file.replacedBy));
	}
	for (const [older, next] of successor) {
		if (next.size <= 1) continue;
		unresolved.add(older);
		for (const candidate of next) unresolved.add(candidate);
	}
	const mayApply = (file: (typeof files)[number]) =>
		file.invalid ||
		((!file.from || file.from <= today) &&
			(!file.through || file.through >= today));
	const datesAgree = (
		file: (typeof files)[number],
		next: (typeof files)[number],
	) =>
		!file.invalid &&
		!next.invalid &&
		!!next.from &&
		(!file.from || file.from < next.from) &&
		(!file.through || file.through < next.from);
	const appliedReplacement = (
		file: (typeof files)[number],
		next: (typeof files)[number],
	) =>
		!unresolved.has(file) &&
		!unresolved.has(next) &&
		datesAgree(file, next) &&
		next.from! <= today;
	return files.flatMap((file): WorkspaceFileStanding[] => {
		const candidates = [...(successor.get(file) ?? [])];
		if (!file.evidence.length && !candidates.length) return [];
		const [next] = candidates;
		const result = (
			status: WorkspaceFileStanding["status"],
			reason: string,
			other?: (typeof files)[number],
			replacement?: Version,
		): WorkspaceFileStanding[] => [
			{
				...file.version,
				status,
				reason,
				replacement,
				evidence: [...file.evidence, ...(other?.evidence ?? [])],
			},
		];
		if (file.invalid)
			return result(
				"unclear",
				"The source gives conflicting or invalid declarations.",
			);
		if (unresolved.has(file) || candidates.length > 1)
			return result(
				"unclear",
				"The replacement could not be matched to one distinct workspace file.",
				next,
			);
		const inconsistentPredecessor = [...(predecessor.get(file) ?? [])].find(
			(older) => unresolved.has(older) || !datesAgree(older, file),
		);
		if (inconsistentPredecessor)
			return result(
				"unclear",
				"The source date conflicts with the file it would replace.",
				inconsistentPredecessor,
			);
		if (next && appliedReplacement(file, next))
			return result(
				"replaced",
				`The replacement took effect on ${next.from}.`,
				next,
				next.version,
			);
		if (next && (!datesAgree(file, next) || unresolved.has(next)))
			return result(
				"unclear",
				"The replacement date is missing or conflicts with the source dates.",
				next,
			);
		if (file.through && file.through < today)
			return result("expired", `Valid through ${file.through}.`);
		if (file.from && file.from > today)
			return result("upcoming", `Effective from ${file.from}.`);
		const conflict =
			file.series &&
			bySeries
				.get(file.series)
				?.find(
					(other) =>
						other !== file &&
						mayApply(other) &&
						!(
							successor.get(other)?.size === 1 &&
							appliedReplacement(other, [...successor.get(other)!][0]!)
						),
				);
		if (conflict)
			return result(
				"unclear",
				"Another file in this source series could also apply.",
				conflict,
			);
		if (file.from)
			return result(
				"current",
				`Effective from ${file.from}${file.through ? ` through ${file.through}` : ""}.`,
			);
		return result("unclear", "The source gives no effective date.");
	});
}
