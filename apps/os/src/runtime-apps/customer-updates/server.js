const pageSize = 30;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const labelPattern = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ’'-]{0,99}$/u;

function validDay(day) {
	if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
	const date = new Date(day);
	return (
		Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day
	);
}

function reviewedSelection(selection) {
	if (
		!Array.isArray(selection) ||
		selection.length < 1 ||
		selection.length > 20
	)
		throw new Error("Choose between 1 and 20 milestones");
	const rows = selection.map(({ id, label }) => {
		if (
			typeof id !== "string" ||
			!idPattern.test(id) ||
			typeof label !== "string" ||
			!labelPattern.test(label.trim())
		)
			throw new Error("Invalid milestone or customer-facing name");
		return { id: id.toLowerCase(), label: label.trim() };
	});
	if (new Set(rows.map(({ id }) => id)).size !== rows.length)
		throw new Error("Choose each milestone once");
	return rows;
}

function archiveBlocks(content, heading) {
	if (content.kind !== "document" || content.suggested)
		throw new Error("Connect a dedicated customer document");
	const blocks = content.blocks.filter(
		(block) => block.type !== "paragraph" || block.text.trim(),
	);
	const [prefix, suffix = ""] = heading.split("{week}");
	for (let index = 0; index < blocks.length; index += 2) {
		const section = blocks[index];
		const list = blocks[index + 1];
		if (
			section.type !== "heading" ||
			section.level !== 2 ||
			!section.text.startsWith(prefix) ||
			!section.text.endsWith(suffix) ||
			!validDay(
				section.text.slice(prefix.length, section.text.length - suffix.length),
			) ||
			list?.type !== "list" ||
			list.ordered ||
			list.items.length === 0 ||
			list.items.some((item) => {
				const [label, day, extra] = item.split(" — ");
				return (
					extra !== undefined || !labelPattern.test(label) || !validDay(day)
				);
			})
		)
			throw new Error(
				"Use a blank document or the existing customer update archive",
			);
	}
	return blocks;
}

export class App {
	constructor(_ctx, env) {
		this.env = env;
		this.settings = env.CONFIG.settings;
	}

	#authorize(publish = false) {
		const { principal, role, preview, actorUserId } = this.env.CALLER;
		if (
			!(
				principal.kind === "tedi" ||
				(["user", "external_agent"].includes(principal.kind) && actorUserId)
			) ||
			!["owner", "build"].includes(role) ||
			(publish && preview)
		)
			throw new Error("Customer update editor access required");
	}

	#work(args) {
		return this.env.TEDIX.workRead(this.settings.projectSlot, {
			view: "milestoneDates",
			...(this.settings.projectId && { projectId: this.settings.projectId }),
			limit: pageSize,
			...args,
		});
	}

	async milestones({ offset = 0 } = {}) {
		this.#authorize();
		if (!Number.isInteger(offset) || offset < 0 || offset > 10000)
			throw new Error("Invalid task page");
		const { project, rows, nextOffset } = await this.#work({ offset });
		return { project: project.name, rows, nextOffset };
	}

	async #review({ week, selection }) {
		if (!validDay(week)) throw new Error("Invalid week");
		const selected = reviewedSelection(selection);
		const [work, { output, revision }] = await Promise.all([
			this.#work({ ids: selected.map(({ id }) => id) }),
			this.env.TEDIX.outputsRead(this.settings.outputSlot, {}),
		]);
		const archive = archiveBlocks(
			revision.content,
			this.settings.copy.documentHeading,
		);
		const dates = new Map(work.rows.map(({ id, day }) => [id, day]));
		const rows = selected.map((row) => ({ ...row, day: dates.get(row.id) }));
		if (rows.some(({ day }) => !validDay(day))) return null;
		return {
			review: {
				projectId: work.project.id,
				outputId: output.id,
				revisionId: revision.id,
				week,
				rows,
			},
			revision,
			archive,
		};
	}

	async review(input) {
		this.#authorize();
		return (await this.#review(input))?.review ?? null;
	}

	async publish({ review }) {
		this.#authorize(true);
		const current = await this.#review({
			week: review.week,
			selection: review.rows,
		});
		if (
			!current ||
			current.review.projectId !== review.projectId ||
			current.review.outputId !== review.outputId ||
			current.review.revisionId !== review.revisionId ||
			current.review.rows.some(
				({ day }, index) => day !== review.rows[index].day,
			)
		)
			return { status: "changed" };

		const { revision, archive } = current;
		await this.env.TEDIX.outputsWrite(this.settings.outputSlot, {
			expectedRevision: revision.revision,
			content: {
				kind: "document",
				suggested: null,
				blocks: [
					...archive,
					{
						type: "heading",
						level: 2,
						text: this.settings.copy.documentHeading.replace(
							"{week}",
							review.week,
						),
					},
					{
						type: "list",
						ordered: false,
						items: current.review.rows.map(
							({ label, day }) => `${label} — ${day}`,
						),
					},
				],
			},
		});
		return { status: "published" };
	}
}
