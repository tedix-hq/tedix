const STATE = "collection";
const MAX_RECIPIENTS = 50;
const CODE = /^[0-9a-f-]{36}$/;

function text(value, max) {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.trim().length > max ||
		!value.isWellFormed()
	)
		throw new Error("Invalid collection input");
	return value.trim();
}

function fields(values, count, max) {
	if (!Array.isArray(values) || values.length !== count)
		throw new Error("Invalid collection input");
	return values.map((value) => text(value, max));
}

export class App {
	constructor(ctx, env) {
		this.kv = ctx.storage.kv;
		this.env = env;
	}

	#organizer() {
		const { role, actorUserId, principal, preview } = this.env.CALLER;
		if (
			!actorUserId ||
			preview ||
			principal.kind === "share_session" ||
			!["owner", "build"].includes(role)
		)
			throw new Error("Organizer access required");
	}

	#recipient(code) {
		if (
			this.env.CALLER.principal.kind !== "share_session" ||
			typeof code !== "string" ||
			!CODE.test(code)
		)
			throw new Error("Reply link unavailable");
		const state = this.kv.get(STATE);
		const recipient = state?.recipients.find((person) => person.code === code);
		if (!recipient?.deliveries) throw new Error("Reply link unavailable");
		return { state, recipient };
	}

	status() {
		this.#organizer();
		const state = this.kv.get(STATE);
		if (!state) return null;
		return {
			questions: state.questions,
			sheetPending: this.kv.get("sheetVersion") !== state.version,
			recipients: state.recipients.map(
				({ email, answers, deliveries, code }) => ({
					email,
					answered: Boolean(answers),
					deliveries,
					...(deliveries ? { code } : {}),
				}),
			),
		};
	}

	prepareCollection({ questions, recipients }) {
		this.#organizer();
		const previous = this.kv.get(STATE);
		if (previous?.recipients.some(({ deliveries }) => deliveries))
			throw new Error("A collection already sent cannot be edited");
		const prompts = fields(questions, 5, 200);
		if (
			!Array.isArray(recipients) ||
			!recipients.length ||
			recipients.length > MAX_RECIPIENTS
		)
			throw new Error("Add between 1 and 50 email addresses");
		const addresses = recipients.map((email) => text(email, 254).toLowerCase());
		if (
			new Set(addresses).size !== addresses.length ||
			addresses.some((email) => !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email))
		)
			throw new Error("Use distinct email addresses");
		this.kv.delete("review");
		this.kv.put(STATE, {
			version: (previous?.version ?? 0) + 1,
			questions: prompts,
			recipients: addresses.map((email) => ({
				email,
				code: crypto.randomUUID(),
				deliveries: 0,
				answers: null,
			})),
		});
		return this.status();
	}

	review(kind) {
		this.#organizer();
		const state = this.kv.get(STATE);
		if (!state || !["invite", "remind"].includes(kind))
			throw new Error("Delivery unavailable");
		const recipients = state.recipients.filter(({ answers, deliveries }) =>
			kind === "invite" ? !deliveries : deliveries > 0 && !answers,
		);
		const id = crypto.randomUUID();
		const emails = recipients.map(({ email }) => email);
		this.kv.put("review", { id, kind, emails });
		return { id, emails };
	}

	confirm(id) {
		this.#organizer();
		const review = this.kv.get("review");
		if (!review || review.id !== id)
			throw new Error("Review the delivery again");
		const state = this.kv.get(STATE);
		let count = 0;
		for (const person of state.recipients) {
			if (
				!review.emails.includes(person.email) ||
				person.answers ||
				(review.kind === "invite" && person.deliveries)
			)
				continue;
			person.deliveries += 1;
			count += 1;
		}
		// Confirmation makes the personal links usable. The organizer sends them.
		this.kv.put(STATE, state);
		this.kv.delete("review");
		return { count };
	}

	form(code) {
		const { state, recipient } = this.#recipient(code);
		return { questions: state.questions, answers: recipient.answers };
	}

	submit(code, answers) {
		const { state, recipient } = this.#recipient(code);
		if (!recipient.answers) {
			recipient.answers = fields(answers, state.questions.length, 1000);
			state.version += 1;
			this.kv.put(STATE, state);
		}
		return { answered: true };
	}

	async syncSheet() {
		if (this.env.CALLER.principal.kind !== "app_trigger") this.#organizer();
		if (!["owner", "build"].includes(this.env.CALLER.role))
			throw new Error("Sheet write requires build access");
		const storage = this.kv;
		const capability = this.env.TEDIX;
		const slot = this.env.CONFIG.settings.replySlot;
		for (let attempt = 0; attempt < 4; attempt += 1) {
			const { revision } = await capability.outputsRead(slot, {});
			const state = storage.get(STATE);
			if (!state || storage.get("sheetVersion") === state.version) return null;
			const columns = ["Recipient", "Reply", ...state.questions];
			const rows = state.recipients.map(({ email, answers }) => [
				email,
				answers ? "Answered" : "Outstanding",
				...(answers ?? state.questions.map(() => "")),
			]);
			const sheetId = "sheet-1";
			try {
				await capability.outputsWrite(slot, {
					expectedRevision: revision.revision,
					content: {
						kind: "sheet",
						columns,
						rows,
						workbook: {
							activeSheetId: sheetId,
							sheets: [
								{
									id: sheetId,
									name: "Replies",
									columns: columns.map((label, index) => ({
										id: `column-${index + 1}`,
										label,
										gridLabel: false,
										width: index === 1 ? 128 : 230,
									})),
									rows: rows.map((row) =>
										row.map((value) => ({
											input: value,
											value,
											format: { numberFormat: "text" },
										})),
									),
								},
							],
						},
					},
				});
			} catch (error) {
				if (!String(error).includes("CONFLICT")) throw error;
				continue;
			}
			if (storage.get(STATE)?.version === state.version) {
				storage.put("sheetVersion", state.version);
				return null;
			}
		}
		throw new Error("The sheet is still catching up");
	}
}
