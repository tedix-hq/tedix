const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const monthPattern = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;
const dayMs = 86_400_000;

function text(value, max) {
	return typeof value === "string" &&
		value.length <= max &&
		value.isWellFormed()
		? value.trim()
		: "";
}

function nextCheck(day, interval) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !monthPattern.test(day.slice(0, 7)))
		return null;
	const time = Date.parse(`${day}T00:00:00Z`);
	if (
		!Number.isFinite(time) ||
		new Date(time).toISOString().slice(0, 10) !== day
	)
		return null;
	if (!Number.isInteger(interval) || interval < 1 || interval > 3650)
		return null;
	const due = new Date(time + interval * dayMs).toISOString().slice(0, 10);
	return monthPattern.test(due.slice(0, 7)) ? due : null;
}

const failed = (error) => ({ error });

export class App {
	constructor(ctx, env) {
		this.storage = ctx.storage;
		this.env = env;
		this.people = new Map(
			env.CONFIG.settings.roster.map(({ id, name }) => [id, { id, name }]),
		);
	}

	#actor() {
		const { principal, actorUserId, role, preview } = this.env.CALLER;
		if (preview || !["owner", "build", "use"].includes(role)) return null;
		if (principal.kind === "tedi")
			return { kind: "tedi", id: principal.id, name: principal.id };
		if (principal.kind === "user" && principal.id !== actorUserId) return null;
		if (!["user", "external_agent"].includes(principal.kind)) return null;
		const person = this.people.get(actorUserId);
		return (
			person && { ...person, kind: principal.kind, principalId: principal.id }
		);
	}

	#ready() {
		return (
			this.storage.sql
				.exec(
					"SELECT name FROM sqlite_master WHERE name = 'workshop_events' AND type = 'table'",
				)
				.toArray().length > 0
		);
	}

	#latest(id) {
		if (!this.#ready()) return null;
		const [row] = this.storage.sql
			.exec(
				"SELECT tool FROM workshop_events WHERE id = ? ORDER BY version DESC LIMIT 1",
				id,
			)
			.toArray();
		return row ? JSON.parse(row.tool) : null;
	}

	#append(tool, action, actor, details) {
		this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS workshop_events (
			id TEXT NOT NULL, version INTEGER NOT NULL, tool TEXT NOT NULL,
			event TEXT NOT NULL, PRIMARY KEY (id, version)
		)`);
		const event = { action, actor, at: new Date().toISOString(), ...details };
		this.storage.sql.exec(
			"INSERT INTO workshop_events (id, version, tool, event) VALUES (?, ?, ?, ?)",
			tool.id,
			tool.version,
			JSON.stringify(tool),
			JSON.stringify(event),
		);
		return { id: tool.id, version: tool.version };
	}

	list({ month } = {}) {
		if (!this.#actor()) return failed("denied");
		if (
			month !== undefined &&
			(typeof month !== "string" || !monthPattern.test(month))
		)
			return failed("invalid");
		const tools = this.#ready()
			? this.storage.sql
					.exec(`SELECT events.tool FROM workshop_events events
				JOIN (SELECT id, MAX(version) AS version FROM workshop_events GROUP BY id) latest
				ON latest.id = events.id AND latest.version = events.version`)
					.toArray()
					.map(({ tool }) => JSON.parse(tool))
			: [];
		if (month) {
			return {
				tools: tools
					.filter(({ due }) => due.startsWith(month))
					.sort(
						(a, b) =>
							a.due.localeCompare(b.due) || a.name.localeCompare(b.name),
					),
			};
		}
		return { tools: tools.sort((a, b) => a.name.localeCompare(b.name)) };
	}

	history({ id } = {}) {
		if (!this.#actor()) return failed("denied");
		if (typeof id !== "string" || !uuid.test(id)) return failed("invalidId");
		id = id.toLowerCase();
		const tool = this.#latest(id);
		if (!tool) return failed("missing");
		const events = this.storage.sql
			.exec(
				"SELECT event FROM workshop_events WHERE id = ? ORDER BY version",
				id,
			)
			.toArray()
			.map(({ event }) => JSON.parse(event));
		return { tool, events };
	}

	register({ id, name, location, ownerId, lastCheck, interval } = {}) {
		const actor = this.#actor();
		if (!actor) return failed("denied");
		const owner = this.people.get(ownerId);
		name = text(name, 120);
		location = text(location, 120);
		const due = typeof lastCheck === "string" && nextCheck(lastCheck, interval);
		if (
			!name ||
			!location ||
			!owner ||
			!due ||
			typeof id !== "string" ||
			!uuid.test(id)
		)
			return failed("invalid");
		id = id.toLowerCase();
		return this.storage.transactionSync(() => {
			if (this.#latest(id)) return failed("exists");
			const tool = {
				id,
				name,
				location,
				owner,
				lastCheck,
				interval,
				due,
				status: "available",
				borrower: null,
				version: 1,
			};
			return this.#append(tool, "registered", actor, {
				name,
				location,
				owner,
				lastCheck,
				interval,
			});
		});
	}

	async update({ id, version, action, borrower, ownerId, note, photo } = {}) {
		const actor = this.#actor();
		if (!actor) return failed("denied");
		if (
			typeof id !== "string" ||
			!uuid.test(id) ||
			!Number.isInteger(version) ||
			version < 1
		)
			return failed("invalid");
		id = id.toLowerCase();
		let original;
		if (action === "damaged") {
			if (
				!text(note, 500) ||
				typeof photo?.outputId !== "string" ||
				!uuid.test(photo.outputId) ||
				photo.outputId !== photo.revisionId
			)
				return failed("photo");
			const { files } = await this.env.TEDIX.outputVersions("workspace_files", {
				view: "resolve",
				files: [{ outputId: photo.outputId, revisionId: photo.revisionId }],
			});
			original = files.find(
				(file) =>
					file.outputId === photo.outputId &&
					file.revisionId === photo.revisionId &&
					file.revision === 1 &&
					file.status === "active" &&
					file.kind === "upload",
			);
			if (!original) return failed("photo");
		}

		// Check the latest state after all asynchronous work. Appending a single
		// event saves the status, ownership, attribution and photo together.
		return this.storage.transactionSync(() => {
			const tool = this.#latest(id);
			if (!tool) return failed("missing");
			if (action === "lend" && tool.status !== "available")
				return failed("unavailable");
			if (tool.version !== version) return failed("changed");
			const next = { ...tool, version: version + 1 };
			switch (action) {
				case "lend": {
					const person = text(borrower, 120);
					if (!person) return failed("invalid");
					return this.#append(
						{ ...next, status: "lent", borrower: person },
						action,
						actor,
						{ borrower: person },
					);
				}
				case "return":
				case "damaged":
					if (tool.status !== "lent") return failed("notLent");
					return this.#append(
						{
							...next,
							status: action === "damaged" ? "damaged" : "available",
							borrower: null,
						},
						action,
						actor,
						{
							borrower: tool.borrower,
							...(original && { note: text(note, 500), photo: original }),
						},
					);
				case "handoff": {
					const owner = this.people.get(ownerId);
					if (!owner || owner.id === tool.owner.id)
						return failed("invalidOwner");
					return this.#append({ ...next, owner }, action, actor, {
						from: tool.owner,
						owner,
					});
				}
				default:
					return failed("invalid");
			}
		});
	}
}
