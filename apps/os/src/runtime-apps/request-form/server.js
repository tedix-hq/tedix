const FORM = "form";
const PENDING = "pending:";
const SEEN = "seen:";
const RECENT = "recent";

const WINDOW_MS = 10 * 60 * 1000;
const PER_SENDER = 3;
const PER_FORM = 30;
const PENDING_LIMIT = 200;
const ANSWER_LIMIT = 2000;
const QUESTION_LIMIT = 10;
const ID = /^[0-9a-f-]{36}$/;

const filled = (cell) => Boolean(cell && String(cell.input ?? "") !== "");
// Stored as text, so an answer beginning with "=" is never run as a formula.
const textCell = (value) => ({
	input: value,
	value,
	format: { numberFormat: "text" },
});
const emptyCell = () => ({ input: "", value: null });

function letter(index) {
	return index < 26
		? String.fromCharCode(65 + index)
		: letter(Math.floor(index / 26) - 1) + letter(index % 26);
}

/**
 * Where a sheet keeps its column names: above the grid, or, for a plain
 * lettered grid with content, in its first row.
 */
function headersOf(table) {
	const grid =
		table.columns.every((column) => column.gridLabel) &&
		(table.rows[0] ?? []).some(filled);
	const names = table.columns.map((column, index) =>
		String(
			grid ? (table.rows[0][index]?.input ?? "") : (column.label ?? ""),
		).trim(),
	);
	return { grid, names };
}

function targetSheet(content, sheetId) {
	const { sheets, activeSheetId } = content.workbook;
	return (
		sheets.find((sheet) => sheet.id === sheetId) ??
		sheets.find((sheet) => sheet.id === activeSheetId) ??
		sheets[0]
	);
}

/**
 * The sheet content with one row per request added. Requests whose ID the
 * sheet already has are skipped, so a retried write cannot add a row twice.
 */
function withRows(content, sheetId, columns, requests) {
	const next = structuredClone(content);
	const table = targetSheet(next, sheetId);
	const blank = !table.rows.some((row) => row.some(filled));
	if (blank && table.columns.every((column) => column.gridLabel)) {
		table.columns = [];
		table.rows = [];
	}
	const { grid, names } = headersOf(table);
	const lower = names.map((name) => name.toLowerCase());
	const columnFor = (name) => {
		const found = lower.indexOf(name.toLowerCase());
		if (found >= 0) return found;
		const index = table.columns.length;
		table.columns.push({
			id: `request-${crypto.randomUUID()}`,
			label: grid ? letter(index) : name,
			gridLabel: grid,
			width: 180,
		});
		for (const row of table.rows) row[index] = emptyCell();
		if (grid) table.rows[0][index] = textCell(name);
		lower[index] = name.toLowerCase();
		return index;
	};
	const idAt = lower.indexOf(columns.requestId.toLowerCase());
	const known = new Set(table.rows.map((row) => row[idAt]?.input));
	let at = table.rows.length;
	while (at > 0 && !table.rows[at - 1].some(filled)) at -= 1;
	for (const request of requests) {
		if (known.has(request.id)) continue;
		const values = [
			[columns.sentAt, request.sentAt],
			[columns.sentBy, request.sentBy],
			...request.answers,
			[columns.requestId, request.id],
		].map(([name, value]) => [columnFor(name), value]);
		const row = table.columns.map(emptyCell);
		for (const [index, value] of values) row[index] = textCell(value);
		table.rows[at] = row;
		at += 1;
	}
	for (const row of table.rows)
		while (row.length < table.columns.length) row.push(emptyCell());
	if (table.id === next.workbook.activeSheetId) {
		next.columns = table.columns.map((column) => column.label);
		next.rows = table.rows.map((row) =>
			row.map((cell) => (cell.input === "" ? null : cell.value)),
		);
	}
	return { content: next, sheetId: table.id };
}

export class App {
	constructor(ctx, env) {
		this.kv = ctx.storage.kv;
		this.env = env;
	}

	// Every method here can be called by anyone who has the link.
	#builder() {
		const { role, principal } = this.env.CALLER;
		if (
			principal.kind === "share_session" ||
			!["owner", "build"].includes(role)
		)
			throw new Error("Builder access required");
	}

	#form() {
		const { title, intro, questions } = this.env.CONFIG.settings;
		return this.kv.get(FORM) ?? { title, intro, questions, open: false };
	}

	#slot() {
		return this.env.CONFIG.settings.requestSlot;
	}

	/** What the sender sees. Never includes anything another person sent. */
	form() {
		const { title, intro, questions, open } = this.#form();
		return open
			? { open, title, intro, questions }
			: { open, title, intro: "", questions: [] };
	}

	submit({ id, answers } = {}) {
		if (typeof id !== "string" || !ID.test(id)) return { error: "invalid" };
		// A resend of an accepted request is the same request.
		if (this.kv.get(SEEN + id)) return { sent: true };
		const { open, questions } = this.#form();
		if (!open) return { error: "closed" };
		const given = answers && typeof answers === "object" ? answers : {};
		const rows = [];
		for (const question of questions) {
			const value = Object.hasOwn(given, question.id) ? given[question.id] : "";
			if (typeof value !== "string" || value.length > ANSWER_LIMIT)
				return { error: "invalid" };
			if (question.required && !value.trim()) return { error: "invalid" };
			rows.push([question.label, value.trim().toWellFormed()]);
		}
		if (!rows.some(([, value]) => value)) return { error: "invalid" };

		const { principal, guest } = this.env.CALLER;
		const now = Date.now();
		const recent = (this.kv.get(RECENT) ?? []).filter(
			([at]) => now - at < WINDOW_MS,
		);
		if (
			recent.length >= PER_FORM ||
			recent.filter(([, sender]) => sender === principal.id).length >=
				PER_SENDER ||
			Array.from(this.kv.list({ prefix: PENDING, limit: PENDING_LIMIT }))
				.length >= PENDING_LIMIT
		)
			return { error: "limited" };
		this.kv.put(RECENT, [...recent, [now, principal.id]]);
		this.kv.put(PENDING + id, {
			id,
			sentAt: `${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC`,
			sentBy: guest ? guest.name.slice(0, 120) : "Team member",
			answers: rows,
		});
		this.kv.put(SEEN + id, now);
		return { sent: true };
	}

	/** Moves waiting requests into the sheet, as the person who set up the app. */
	async deliver() {
		// The follow-up trigger runs with build access; a sender has `use`.
		this.#builder();
		const slot = this.#slot();
		for (let attempt = 0; attempt < 4; attempt += 1) {
			const requests = Array.from(
				this.kv.list({ prefix: PENDING, limit: 50 }),
				([, request]) => request,
			).sort((a, b) => a.sentAt.localeCompare(b.sentAt));
			if (!requests.length) return { waiting: 0 };
			const { revision } = await this.env.TEDIX.outputsRead(slot, {});
			const { content, sheetId } = withRows(
				revision.content,
				this.kv.get("sheet"),
				this.env.CONFIG.settings.columns,
				requests,
			);
			try {
				await this.env.TEDIX.outputsWrite(slot, {
					content,
					expectedRevision: revision.revision,
				});
			} catch (error) {
				if (!String(error).includes("CONFLICT")) throw error;
				continue;
			}
			this.kv.put("sheet", sheetId);
			for (const { id } of requests) this.kv.delete(PENDING + id);
		}
		return {
			waiting: Array.from(this.kv.list({ prefix: PENDING })).length,
		};
	}

	async setup() {
		this.#builder();
		let columns = null;
		try {
			const { revision } = await this.env.TEDIX.outputsRead(this.#slot(), {});
			const taken = Object.values(this.env.CONFIG.settings.columns);
			columns = headersOf(
				targetSheet(revision.content, this.kv.get("sheet")),
			).names.filter((name) => name && !taken.includes(name));
		} catch {
			// The form stays editable; the screen says the sheet can't be read.
		}
		return {
			...this.#form(),
			columns,
			waiting: Array.from(this.kv.list({ prefix: PENDING })).length,
		};
	}

	save({ title, intro = "", questions } = {}) {
		this.#builder();
		const taken = new Set(
			Object.values(this.env.CONFIG.settings.columns).map((name) =>
				name.toLowerCase(),
			),
		);
		const text = (value, max) =>
			typeof value === "string" && value.length <= max ? value.trim() : null;
		const name = text(title, 100);
		const about = text(intro, 500);
		if (
			!name ||
			about === null ||
			!Array.isArray(questions) ||
			questions.length < 1 ||
			questions.length > QUESTION_LIMIT
		)
			return { error: "questions" };
		const saved = [];
		const ids = new Set();
		for (const question of questions) {
			const label = text(question?.label, 120);
			const id = question?.id;
			if (
				!label ||
				taken.has(label.toLowerCase()) ||
				typeof id !== "string" ||
				!/^[a-z0-9-]{1,40}$/.test(id) ||
				ids.has(id)
			)
				return { error: "questions" };
			taken.add(label.toLowerCase());
			ids.add(id);
			saved.push({
				id,
				label,
				long: question.long === true,
				required: question.required === true,
			});
		}
		this.kv.put(FORM, {
			title: name,
			intro: about,
			questions: saved,
			open: this.#form().open,
		});
		return { saved: true };
	}

	async setOpen({ open } = {}) {
		this.#builder();
		// A form must not open when its answers have nowhere to go.
		if (open === true) {
			try {
				await this.env.TEDIX.outputsRead(this.#slot(), {});
			} catch {
				return { error: "sheet" };
			}
		}
		this.kv.put(FORM, { ...this.#form(), open: open === true });
		return { open: open === true };
	}
}
