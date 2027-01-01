// Only replace a top-level heading or paragraph whose inline structure can be
// kept intact. A single marked run can retain its marks; mixed runs need Doc.
function passage(node) {
	if (node.type !== "heading" && node.type !== "paragraph") return null;
	const inline = node.content ?? [];
	if (!inline.length) return "";
	return inline.length === 1 && inline[0].type === "text"
		? inline[0].text
		: null;
}

function nodes(revision) {
	if (revision.content.kind !== "document" || revision.content.file)
		throw new Error("document");
	return revision.content.richText.content;
}

function checkLayout(before, after) {
	if (
		before.length !== after.length ||
		before.some((node, index) => node.type !== after[index].type)
	)
		throw new Error("layout");
	// If an existing passage appears at a different position, its index
	// is no longer a safe correspondence. Ignore repeated text in place.
	const oldPositions = new Map();
	for (const [index, node] of before.entries()) {
		const text = passage(node);
		if (text) oldPositions.set(text, oldPositions.has(text) ? -1 : index);
	}
	for (const [index, node] of after.entries()) {
		const text = passage(node);
		const previous = oldPositions.get(text);
		if (
			previous >= 0 &&
			previous !== index &&
			passage(after[previous]) !== text
		)
			throw new Error("layout");
	}
}

export function linkDocuments(source, target) {
	const from = nodes(source);
	checkLayout(from, nodes(target));
	if (!from.some((node) => passage(node))) throw new Error("layout");
	return {
		sourceOutputId: source.outputId,
		sourceRevision: source.revision,
		targetOutputId: target.outputId,
		targetRevision: target.revision,
		reviewed: [],
	};
}

export function reviewPassages(
	source,
	target,
	original,
	targetBase,
	revisions,
) {
	const current = nodes(source);
	const english = nodes(target);
	const baseline = nodes(original);
	checkLayout(baseline, current);
	checkLayout(nodes(targetBase), english);
	const reviewed = new Map(
		target.content.translationReview.reviewed.map(
			({ index, sourceRevision }) => [
				index,
				nodes(revisions.get(sourceRevision))[index],
			],
		),
	);
	return current.flatMap((node, index) => {
		const previous = reviewed.get(index) ?? baseline[index];
		const before = passage(previous);
		const after = passage(node);
		if (before === after && before !== null) return [];
		if (before === null || after === null) {
			if (JSON.stringify(previous) !== JSON.stringify(node))
				throw new Error("layout");
			return [];
		}
		const translation = passage(english[index]);
		if (translation === null || !after.trim()) throw new Error("layout");
		const maxLength = english[index].type === "heading" ? 2_000 : 20_000;
		return [{ index, before, after, translation, maxLength }];
	});
}

export function updatePassage(target, sourceRevision, index, text) {
	const content = target.content;
	const current = nodes(target);
	const node = current[index];
	const inline = node.content?.[0] ?? { type: "text" };
	const link = content.translationReview;
	return {
		...content,
		parseMarkdown: false,
		// The host rebuilds semantic blocks from the updated rich text.
		blocks: [],
		richText: {
			...content.richText,
			content: current.map((part, position) =>
				position === index && text !== passage(node)
					? { ...node, content: [{ ...inline, text }] }
					: part,
			),
		},
		translationReview: {
			...link,
			reviewed: [
				...link.reviewed.filter((entry) => entry.index !== index),
				{ index, sourceRevision },
			],
		},
	};
}
