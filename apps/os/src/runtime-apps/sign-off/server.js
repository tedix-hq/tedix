// Document nodes the app can show in full. Anything else fails closed, so
// nobody approves a version with a part of it missing from the screen.
const shown = new Set([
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

function checkShown(node) {
	if (!shown.has(node.type)) throw new Error("unsupported");
	for (const child of node.content ?? []) checkShown(child);
}

/** Heading anchors are added by the editor; they are not a change of text. */
const wording = (node) =>
	JSON.stringify(node, (key, value) =>
		key === "headingId" ? undefined : value,
	);

function statusOf({ people, answers }) {
	if (answers.at(-1)?.answer === "changes") return "stopped";
	return answers.length === people.length ? "signed" : "waiting";
}

export class App {
	constructor(ctx, env) {
		this.sql = ctx.storage.sql;
		this.env = env;
		this.slot = env.CONFIG.settings.documentSlot;
		this.title = env.CONFIG.settings.copy.title;
	}

	// SQL, not KV: the Data tab lets builders edit KV, and answers are a record.
	#rounds() {
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS rounds (id INTEGER PRIMARY KEY, record TEXT NOT NULL)",
		);
		return this.sql
			.exec("SELECT id, record FROM rounds ORDER BY id DESC LIMIT 20")
			.toArray()
			.map(({ id, record }) => ({ id, ...JSON.parse(record) }));
	}

	#save({ id, ...record }) {
		this.sql.exec(
			"UPDATE rounds SET record = ? WHERE id = ?",
			JSON.stringify(record),
			id,
		);
	}

	/** The saved document, read under the caller's own access. */
	async #page() {
		const { output, revision } = await this.env.TEDIX.outputsRead(
			this.slot,
			{},
		);
		const { content } = revision;
		const access = JSON.parse(revision.accessEnvelope);
		if (
			content.kind !== "document" ||
			!content.richText ||
			content.file ||
			access?.version !== 1 ||
			!Array.isArray(access.sources) ||
			access.sources.length
		)
			throw new Error("unsupported");
		checkShown(content.richText);
		return {
			outputId: output.id,
			title: output.title,
			version: revision.revision,
			body: content.richText,
		};
	}

	/** Answers and choices are a person's own: never an agent or a preview. */
	#person() {
		const { principal, actorUserId, role, preview } = this.env.CALLER;
		if (
			principal.kind !== "user" ||
			!actorUserId ||
			principal.id !== actorUserId ||
			preview ||
			!["owner", "build"].includes(role)
		)
			throw new Error("access");
		return actorUserId;
	}

	/** People who can already open the file; throws when the caller cannot. */
	#people() {
		return this.env.TEDIX.outputsSignoff(this.slot, { action: "people" });
	}

	#view(round, page) {
		const { body, outputId, ...record } = round;
		return {
			...record,
			status: statusOf(round),
			edited:
				outputId !== page.outputId || wording(body) !== wording(page.body),
		};
	}

	signoffGuide() {
		const { workspaceId, gadgetId } = this.env.CALLER;
		return {
			app: this.title,
			path: `/workspace/${workspaceId}?workpiece=gadget%3A${gadgetId}&pane=workpiece`,
			owner:
				"The person who made the document, or a workspace administrator, opens the app, chooses two to five people in order and starts.",
			signers:
				"Each person opens the app on their turn, reads the saved version and approves it or asks for changes with a reason.",
		};
	}

	async signoffStatus() {
		if (!["owner", "build"].includes(this.env.CALLER.role))
			throw new Error("access");
		const page = await this.#page();
		const [round] = this.#rounds();
		return {
			document: { title: page.title, version: page.version },
			signoff: round ? this.#view(round, page) : null,
		};
	}

	async read() {
		const me = this.#person();
		const page = await this.#page();
		const { people, mayStart } = await this.#people();
		const [round, ...earlier] = this.#rounds();
		return {
			me,
			mayStart,
			...(mayStart && { people }),
			document: {
				title: page.title,
				version: page.version,
				// While a sign-off runs, everyone reads the exact version it is for.
				body: round ? round.body : page.body,
			},
			signoff: round ? this.#view(round, page) : null,
			earlier: earlier.map((record) => this.#view(record, page)),
		};
	}

	async start({ people: chosen, version, after }) {
		const me = this.#person();
		const page = await this.#page();
		const { people, mayStart } = await this.#people();
		if (!mayStart) throw new Error("access");
		const picked = Array.isArray(chosen)
			? chosen.map((id) => people.find((person) => person.id === id))
			: [];
		if (
			picked.length < 2 ||
			picked.length > 5 ||
			picked.includes(undefined) ||
			new Set(chosen).size !== chosen.length
		)
			throw new Error("people");
		if (version !== page.version) return { status: "edited" };
		if ((this.#rounds()[0]?.id ?? null) !== after) return { status: "changed" };
		this.sql.exec(
			"INSERT INTO rounds (record) VALUES (?)",
			JSON.stringify({
				outputId: page.outputId,
				version,
				body: page.body,
				people: picked,
				answers: [],
				startedBy: me,
				startedAt: new Date().toISOString(),
			}),
		);
		return { status: "started", ...(await this.#ask(picked[0], me)) };
	}

	async answer({ id, step, answer, reason }) {
		const me = this.#person();
		const page = await this.#page();
		await this.#people();
		// Nothing awaits between this read and the save, so one answer wins.
		const [round] = this.#rounds();
		if (
			!round ||
			round.id !== id ||
			round.answers.length !== step ||
			statusOf(round) !== "waiting"
		)
			return { status: "changed" };
		const person = round.people[step];
		if (person.id !== me) throw new Error("access");
		if (this.#view(round, page).edited) return { status: "edited" };
		const why = typeof reason === "string" ? reason.trim() : "";
		if (
			!["approved", "changes"].includes(answer) ||
			why.length > 1000 ||
			(answer === "changes" && !why)
		)
			throw new Error("failed");
		round.answers.push({
			answer,
			...(answer === "changes" && { reason: why }),
			at: new Date().toISOString(),
		});
		this.#save(round);
		const next = answer === "approved" ? round.people[step + 1] : undefined;
		return { status: "saved", ...(next && (await this.#ask(next, me))) };
	}

	/** Put the turn in the person's Inbox. The answer stays saved either way. */
	async #ask(person, me) {
		if (person.id === me) return {};
		try {
			const { asked } = await this.env.TEDIX.outputsSignoff(this.slot, {
				action: "ask",
				userId: person.id,
				appName: this.title,
			});
			return asked ? {} : { notNotified: person.name };
		} catch {
			return { notNotified: person.name };
		}
	}
}
