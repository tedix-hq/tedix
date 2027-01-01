const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const stateKey = "acceptedQuote";
const documentSlots = ["invoice_draft", "order"];
const decimal = /^[+-]?\d+(?:\.\d+)?$/;
const cell = (value) =>
	typeof value === "string" || typeof value === "number"
		? String(value).trim()
		: "";
const ref = ({ output, revision }) => ({
	outputId: output.id,
	revisionId: revision.id,
	revision: revision.revision,
});
const revisionHref = ({ outputId, revision }) =>
	`/outputs/${outputId}?sourceVersion=${revision}`;
const paragraph = (text) => ({ type: "paragraph", text });
const link = (label, href) => paragraph(`[${label}](${href})`);

function readQuote(content, { columns, totalLabel }) {
	if (content.kind !== "sheet") throw new Error("invalidQuote");
	const headers = content.columns.map(cell);
	const indexes = columns.map((column) => headers.indexOf(column));
	if (
		columns.length !== 9 ||
		new Set(indexes).size !== 9 ||
		indexes.includes(-1) ||
		columns.some(
			(column) => headers.indexOf(column) !== headers.lastIndexOf(column),
		)
	)
		throw new Error("invalidQuote");
	const rows = content.rows
		.filter((row) => row.some((value) => cell(value) !== ""))
		.map((row) => indexes.map((index) => cell(row[index])));
	const total = rows.pop();
	const currency = total?.[1];
	if (
		!total ||
		total[0] !== totalLabel ||
		!/^[A-Z]{3}$/.test(currency) ||
		total.slice(2, 6).some(Boolean) ||
		!total.slice(6).every((value) => decimal.test(value)) ||
		!rows.length ||
		rows.length > 100 ||
		rows.some(
			([item, code, quantity, unitPrice, unit, rate, ...amounts]) =>
				!item ||
				item === totalLabel ||
				item.length > 200 ||
				code !== currency ||
				unit.length > 30 ||
				![quantity, unitPrice, ...amounts].every(
					(value) => value.length <= 30 && decimal.test(value),
				) ||
				rate.length > 30 ||
				!decimal.test(rate.replace(/%$/, "")),
		) ||
		total.slice(6).some((value) => value.length > 30)
	)
		throw new Error("invalidQuote");
	return { columns, rows, total };
}

function plainQuote({ revision }) {
	// Existing Output writes preserve the destination's access envelope. Only
	// copy ordinary workspace figures, never data derived from protected sources.
	const access = JSON.parse(revision.accessEnvelope);
	if (
		access?.version !== 1 ||
		!Array.isArray(access.sources) ||
		access.sources.length ||
		revision.content.workbook?.sheets?.some((sheet) =>
			sheet.rows.some((row) => row.some((value) => value?.source)),
		)
	)
		throw new Error("restrictedQuote");
}

function blank({ revision }) {
	const { content } = revision;
	return (
		content.kind === "document" &&
		!content.suggested &&
		content.blocks.every(
			(block) => block.type === "paragraph" && !block.text.trim(),
		) &&
		(!content.richText ||
			content.richText.content.every(
				(node) => node.type === "paragraph" && !node.content?.length,
			))
	);
}

export class App {
	constructor(ctx, env) {
		this.kv = ctx.storage.kv;
		this.env = env;
	}

	#authorize(write = false) {
		const { role, preview, principal, actorUserId } = this.env.CALLER;
		if (
			!["owner", "build", "use"].includes(role) ||
			!(principal.kind === "tedi" || actorUserId) ||
			(write && (preview || !actorUserId || role === "use"))
		)
			throw new Error("notPermitted");
	}

	async #files(view, refs) {
		const { files } = await this.env.TEDIX.outputVersions("versions", {
			view,
			files: refs.map(({ outputId, revisionId }) => ({ outputId, revisionId })),
		});
		if (
			refs.some(
				({ outputId, revisionId }) =>
					!files.some(
						(file) =>
							file.outputId === outputId &&
							file.revisionId === revisionId &&
							file.status === "active",
					),
			)
		)
			throw new Error("filesUnavailable");
	}

	async read() {
		this.#authorize();
		const saved = this.kv.get(stateKey);
		if (saved) {
			const { quote, price, files, complete } = saved;
			await this.#files("resolve", [quote, price, ...Object.values(files)]);
			return { quote, price, files, state: complete ? "complete" : "pending" };
		}
		const [quote, price] = await Promise.all(
			["quote", "price"].map((slot) => this.env.TEDIX.outputsRead(slot, {})),
		);
		if (
			price.revision.content.kind !== "sheet" ||
			quote.output.id === price.output.id
		)
			throw new Error("invalidPrice");
		return {
			state: "review",
			quote: ref(quote),
			price: ref(price),
			figures: readQuote(quote.revision.content, this.env.CONFIG.settings),
		};
	}

	async accept({
		quoteRevisionId,
		priceRevisionId,
		decisionId,
		deliveryTaskIds,
	}) {
		this.#authorize(true);
		if (
			![quoteRevisionId, priceRevisionId].every((id) => uuid.test(id)) ||
			(decisionId && !uuid.test(decisionId)) ||
			!Array.isArray(deliveryTaskIds) ||
			deliveryTaskIds.length > 20 ||
			!deliveryTaskIds.every((id) => uuid.test(id))
		)
			throw new Error("invalidLinks");
		if (this.kv.get(stateKey)) throw new Error("alreadyAccepted");

		const [quote, price, invoice, order] = await Promise.all(
			["quote", "price", ...documentSlots].map((slot) =>
				this.env.TEDIX.outputsRead(slot, {}),
			),
		);
		if (
			quote.revision.id !== quoteRevisionId ||
			price.revision.id !== priceRevisionId
		)
			throw new Error("stale");
		if (
			new Set([quote, price, invoice, order].map(({ output }) => output.id))
				.size !== 4 ||
			price.revision.content.kind !== "sheet" ||
			!blank(invoice) ||
			!blank(order)
		)
			throw new Error("setup");
		plainQuote(quote);
		const figures = readQuote(quote.revision.content, this.env.CONFIG.settings);
		await this.#files("pin", [ref(quote), ref(price)]);
		if (this.kv.get(stateKey)) throw new Error("alreadyAccepted");

		this.kv.put(stateKey, {
			quote: ref(quote),
			price: ref(price),
			figures,
			destinations: { invoice_draft: ref(invoice), order: ref(order) },
			labels: this.env.CONFIG.settings.copy,
			decisionId,
			deliveryTaskIds: [...new Set(deliveryTaskIds)],
			marker: crypto.randomUUID(),
			files: {},
		});
		return this.finish();
	}

	async finish() {
		this.#authorize(true);
		const saved = this.kv.get(stateKey);
		if (!saved || saved.complete) return this.read();
		await this.#files("resolve", [saved.quote, saved.price]);
		for (const slot of documentSlots) await this.#saveDocument(slot);
		const latest = this.kv.get(stateKey);
		await this.#files("pin", Object.values(latest.files));
		const { quote, price, files } = latest;
		this.kv.put(stateKey, { quote, price, files, complete: true });
		return this.read();
	}

	async #saveDocument(slot) {
		const saved = this.kv.get(stateKey);
		if (saved.files[slot]) return;
		const target = saved.destinations[slot];
		const current = await this.env.TEDIX.outputsRead(slot, {});
		if (current.output.id !== target.outputId)
			throw new Error("destinationsChanged");
		const marker = `${saved.labels.record}: ${saved.marker}`;
		const alreadyWritten =
			current.revision.revision === target.revision + 1 &&
			current.revision.content.blocks?.some(
				({ type, text }) => type === "paragraph" && text === marker,
			);
		if (
			!alreadyWritten &&
			(current.revision.id !== target.revisionId || !blank(current))
		)
			throw new Error("destinationsChanged");
		const result = alreadyWritten
			? current
			: await this.env.TEDIX.outputsWrite(slot, {
					expectedOutputId: target.outputId,
					expectedRevision: target.revision,
					content: this.#document(saved, slot, marker),
				});
		const latest = this.kv.get(stateKey);
		if (!latest.files[slot]) {
			this.kv.put(stateKey, {
				...latest,
				files: { ...latest.files, [slot]: ref(result) },
			});
		}
	}

	#document(saved, slot, marker) {
		const { labels, figures, quote, price, decisionId, deliveryTaskIds } =
			saved;
		const order = slot === "order";
		const blocks = [
			{ type: "heading", level: 1, text: labels[slot] },
			...(order ? [] : [paragraph(labels.draftNotice)]),
			link(labels.acceptedQuote, revisionHref(quote)),
			link(labels.price, revisionHref(price)),
			...(decisionId
				? [link(labels.decision, `/work/interactions/${decisionId}`)]
				: []),
			{
				type: "table",
				headers: figures.columns,
				rows: [...figures.rows, figures.total],
			},
		];
		if (order) {
			blocks.push(
				link(labels.invoice_draft, revisionHref(saved.files.invoice_draft)),
			);
			for (const [index, id] of deliveryTaskIds.entries()) {
				blocks.push(
					link(`${labels.deliveryTask} ${index + 1}`, `/work/items/${id}`),
				);
			}
		}
		return { kind: "document", blocks: [...blocks, paragraph(marker)] };
	}
}
