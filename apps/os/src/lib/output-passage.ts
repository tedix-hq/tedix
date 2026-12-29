/** A link to one comment on a file: `comment:<id>`. */
export function parseCommentPassage(value: unknown): string | undefined {
	return typeof value === "string"
		? /^comment:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(
				value,
			)?.[1]
		: undefined;
}

/** A location in a saved file, independent of its editor or workspace. */
export function parseOutputPassage(value: unknown) {
	if (typeof value !== "string" || value.length > 62) return;
	const match =
		/^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):([1-9]\d{0,15}):(0|[1-9]\d{0,5})$/i.exec(
			value,
		);
	if (!match) return;
	const revision = Number(match[2]);
	if (!Number.isSafeInteger(revision)) return;
	return { outputId: match[1]!, revision, index: Number(match[3]) };
}

export function outputPassageIndex(
	value: unknown,
	outputId: string,
	revision: number,
) {
	const passage = parseOutputPassage(value);
	return passage?.outputId === outputId && passage.revision === revision
		? passage.index
		: undefined;
}
