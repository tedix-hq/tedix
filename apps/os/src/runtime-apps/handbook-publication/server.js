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

function readChangeNote({ summary, effectiveDate }) {
	if (
		typeof summary !== "string" ||
		!summary.trim() ||
		summary.trim().length > 1000 ||
		typeof effectiveDate !== "string" ||
		!/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)
	)
		throw new Error("invalid");
	const date = new Date(effectiveDate);
	if (
		!Number.isFinite(date.getTime()) ||
		date.toISOString().slice(0, 10) !== effectiveDate
	)
		throw new Error("invalid");
	return { summary: summary.trim(), effectiveDate };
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
			reader: copy.shareHelp,
		};
	}

	#authorReviewKey() {
		const { principal, role, preview, actorUserId } = this.env.CALLER;
		if (
			principal.kind !== "user" ||
			!actorUserId ||
			preview ||
			!["owner", "build"].includes(role)
		)
			throw new Error("access");
		return `review:${actorUserId}`;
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

	async review(input) {
		const key = this.#authorReviewKey();
		const note = readChangeNote(input);
		const { draft, published } = await this.#files();
		documentBody(published);
		const body = this.#readerBody(draft, note);
		const token = crypto.randomUUID();
		this.kv.put(key, {
			token,
			expiresAt: Date.now() + reviewLifetimeMs,
			note,
			draftId: draft.revision.id,
			publishedId: published.revision.id,
			outputId: published.output.id,
		});
		return { token, version: draft.revision.revision, body };
	}

	async publish({ token }) {
		const key = this.#authorReviewKey();
		const review = this.kv.get(key);
		if (!review || review.token !== token || review.expiresAt <= Date.now())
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
