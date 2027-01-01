const reviewLifetimeMs = 30 * 60 * 1000;

// Only document nodes without embedded resources can cross onto the reader
// copy. Unknown nodes fail closed so an author never approves missing text.
const textNodes = new Set([
	"doc",
	"heading",
	"paragraph",
	"text",
	"bulletList",
	"orderedList",
	"listItem",
	"codeBlock",
	"table",
	"tableRow",
	"tableCell",
	"tableHeader",
	"horizontalRule",
	"tableOfContents",
	"callout",
	"details",
	"detailsSummary",
	"detailsContent",
	"taskList",
	"taskItem",
	"blockquote",
	"hardBreak",
]);

function readerNode(node) {
	if (!textNodes.has(node.type)) throw new Error("exportRestricted");
	const { marks, content, ...text } = node;
	return {
		...text,
		...(marks && { marks: marks.filter(({ type }) => type !== "link") }),
		...(content && { content: content.map(readerNode) }),
	};
}

const line = (type, text, attrs) => ({
	type,
	...(attrs && { attrs }),
	content: [{ type: "text", text }],
});

function validDate(value) {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
		return false;
	const date = new Date(value);
	return (
		Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
	);
}

const words = (text) => text.replace(/\s+/g, " ").trim();
const nodeText = (node) =>
	node.type === "hardBreak"
		? " "
		: (node.text ?? (node.content ?? []).map(nodeText).join(""));

function textBlocks(nodes) {
	return nodes.flatMap((node) => {
		const children = node.content ?? [];
		if (children.some((child) => child.type === "text"))
			return [words(nodeText(node))];
		return textBlocks(children);
	});
}

function sectionHeadings(body) {
	const headings = (body.content ?? []).flatMap((node) => {
		if (node.type !== "heading") return [];
		const title = words(nodeText(node));
		if (!title || title.length > 240) return [];
		const id = node.attrs?.headingId;
		return [{ key: id ? `id:${id}` : `title:${title}`, title }];
	});
	const counts = new Map();
	for (const { key } of headings) counts.set(key, (counts.get(key) ?? 0) + 1);
	return headings.filter(({ key }) => counts.get(key) === 1);
}

function documentBody({ revision }) {
	const { content } = revision;
	const access = JSON.parse(revision.accessEnvelope);
	if (
		content.kind !== "document" ||
		!content.richText ||
		content.file ||
		content.suggested ||
		access?.version !== 1 ||
		!Array.isArray(access.sources) ||
		access.sources.length
	)
		throw new Error("exportRestricted");
	return content.richText;
}

export class App {
	constructor(ctx, env) {
		this.kv = ctx.storage.kv;
		this.env = env;
		this.settings = env.CONFIG.settings;
	}

	publicationGuide() {
		const { copy } = this.settings;
		const { workspaceId, gadgetId } = this.env.CALLER;
		return {
			app: copy.title,
			path: `/workspace/${workspaceId}?workpiece=gadget%3A${gadgetId}&pane=workpiece`,
			author: copy.intro,
			confirmation: copy.confirm,
			reader: `${copy.followHelp} ${copy.shareHelp}`,
		};
	}

	#authorReviewKey() {
		const { principal, role, preview, actorUserId } = this.env.CALLER;
		if (
			principal.kind !== "user" ||
			!actorUserId ||
			principal.id !== actorUserId ||
			preview ||
			!["owner", "build"].includes(role)
		)
			throw new Error("access");
		return `review:${actorUserId}`;
	}

	#canManageSections() {
		const { principal, role, preview } = this.env.CALLER;
		return (
			!preview &&
			["owner", "build"].includes(role) &&
			["user", "external_agent", "tedi"].includes(principal.kind)
		);
	}

	async #reviewSections() {
		const draft = await this.env.TEDIX.outputsRead(this.settings.draftSlot, {});
		const { content } = draft.revision;
		if (content.kind !== "document" || !content.richText)
			throw new Error("exportRestricted");
		const key = `sections:${draft.output.id}`;
		return { key, headings: sectionHeadings(content.richText) };
	}

	async sectionReviews() {
		const { principal, actorUserId, preview, role } = this.env.CALLER;
		const manage = this.#canManageSections();
		if (
			!manage &&
			(preview ||
				role !== "use" ||
				principal.kind !== "user" ||
				!actorUserId ||
				principal.id !== actorUserId)
		)
			throw new Error("access");
		const { key, headings } = await this.#reviewSections();
		const saved = this.kv.get(key) ?? {};
		const owners = this.settings.reviewOwners ?? [];
		const today = new Date().toISOString().slice(0, 10);
		const sections = headings.flatMap((heading) => {
			const review = saved[heading.key];
			if (!manage && review?.ownerId !== actorUserId) return [];
			return [
				{
					...heading,
					review: review
						? {
								...review,
								ownerName:
									owners.find(({ id }) => id === review.ownerId)?.name ??
									review.ownerName,
								overdue: review.reviewDate < today,
							}
						: null,
				},
			];
		});
		return { sections, ...(manage && { owners }) };
	}

	async saveSectionReview({
		sectionKey,
		ownerId,
		reviewDate,
		flagged,
		expectedVersion,
	}) {
		if (!this.#canManageSections()) throw new Error("access");
		const owner = (this.settings.reviewOwners ?? []).find(
			({ id }) => id === ownerId,
		);
		if (!owner || !validDate(reviewDate) || typeof flagged !== "boolean")
			throw new Error("invalidSection");
		const { key, headings } = await this.#reviewSections();
		const saved = this.kv.get(key) ?? {};
		if (
			!headings.some((heading) => heading.key === sectionKey) ||
			(saved[sectionKey]?.version ?? null) !== expectedVersion
		)
			return { status: "changed" };
		this.kv.put(key, {
			...saved,
			[sectionKey]: {
				ownerId,
				ownerName: owner.name,
				reviewDate,
				flagged,
				version: crypto.randomUUID(),
			},
		});
		return { status: "saved" };
	}

	async #files() {
		const [draft, published] = await Promise.all([
			this.env.TEDIX.outputsRead(this.settings.draftSlot, {}),
			this.env.TEDIX.outputsRead(this.settings.publishedSlot, {}),
		]);
		if (draft.output.id === published.output.id)
			throw new Error("exportRestricted");
		return { draft, published };
	}

	#readerBody(draft, { summary, effectiveDate }) {
		const body = readerNode(documentBody(draft));
		const { copy } = this.settings;
		return {
			type: "doc",
			content: [
				line("heading", copy.summary, { level: 2 }),
				line(
					"paragraph",
					copy.readerVersion.replace(
						"{version}",
						String(draft.revision.revision),
					),
				),
				line("paragraph", copy.effectiveLine.replace("{date}", effectiveDate)),
				line("paragraph", summary),
				...(body.content ?? []),
			],
		};
	}

	async review({ summary, effectiveDate, passage }) {
		const key = this.#authorReviewKey();
		if (
			typeof summary !== "string" ||
			!summary.trim() ||
			summary.trim().length > 1000 ||
			!validDate(effectiveDate)
		)
			throw new Error("invalid");
		const excerpt = typeof passage === "string" ? words(passage) : "";
		if (!excerpt || excerpt.length > 400) throw new Error("invalidPassage");
		const { draft, published } = await this.#files();
		const current = documentBody(published).content ?? [];
		const { copy } = this.settings;
		const publishedBody =
			current[0]?.type === "heading" &&
			nodeText(current[0]) === copy.summary &&
			nodeText(current[1] ?? {}).startsWith(
				copy.readerVersion.split("{version}")[0],
			) &&
			nodeText(current[2] ?? {}).startsWith(
				copy.effectiveLine.split("{date}")[0],
			) &&
			current[3]?.type === "paragraph"
				? current.slice(4)
				: current;
		const previousBlocks = new Set(textBlocks(publishedBody));
		const nextBlocks = textBlocks(documentBody(draft).content ?? []);
		const changed = nextBlocks.some(
			(block) => block.includes(excerpt) && !previousBlocks.has(block),
		);
		const removed =
			!nextBlocks.some((block) => block.includes(excerpt)) &&
			[...previousBlocks].some((block) => block.includes(excerpt));
		if (!changed && !removed) throw new Error("invalidPassage");
		const readerNotice = {
			passage: excerpt,
			effectiveDate,
			...(removed && { removed: true }),
		};
		const note = { summary: summary.trim(), effectiveDate };
		const body = this.#readerBody(draft, note);
		const token = crypto.randomUUID();
		this.kv.put(key, {
			token,
			expiresAt: Date.now() + reviewLifetimeMs,
			note,
			readerNotice,
			draftId: draft.revision.id,
			publishedId: published.revision.id,
			outputId: published.output.id,
		});
		return { token, version: draft.revision.revision, body, readerNotice };
	}

	async publish({ token }) {
		const key = this.#authorReviewKey();
		const review = this.kv.get(key);
		if (
			!review?.readerNotice ||
			review.token !== token ||
			review.expiresAt <= Date.now()
		)
			return { status: "changed" };
		const { draft, published } = await this.#files();
		if (
			this.kv.get(key)?.token !== token ||
			draft.revision.id !== review.draftId ||
			published.revision.id !== review.publishedId ||
			published.output.id !== review.outputId
		)
			return { status: "changed" };
		await this.env.TEDIX.outputsWrite(this.settings.publishedSlot, {
			expectedOutputId: review.outputId,
			expectedRevision: published.revision.revision,
			readerNotice: review.readerNotice,
			content: {
				kind: "document",
				richText: this.#readerBody(draft, review.note),
				suggested: null,
			},
		});
		if (this.kv.get(key)?.token === token) this.kv.delete(key);
		return { status: "published", version: draft.revision.revision };
	}
}
