const slot = "workspace_files";
const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;
const validMonth = (month) =>
	typeof month === "string" && monthPattern.test(month);
const eventKey = (month, sequence) =>
	`month:${month}:${String(sequence).padStart(12, "0")}`;
const isSequence = (number) =>
	Number.isSafeInteger(number) && number >= 0 && number < 999999999999;

export class App {
	constructor(ctx, env) {
		this.kv = ctx.storage.kv;
		this.env = env;
	}

	#authorize(write = false) {
		const { principal, role, preview, actorUserId } = this.env.CALLER;
		if (
			!(
				principal.kind === "tedi" ||
				(["user", "external_agent"].includes(principal.kind) && actorUserId)
			) ||
			!["owner", "build", "use"].includes(role) ||
			(write && (preview || role === "use"))
		)
			throw new Error("Month close is unavailable for this caller");
	}

	#history(month, before, limit) {
		return [
			...this.kv
				.list({
					prefix: `month:${month}:`,
					...(before === undefined ? {} : { end: eventKey(month, before) }),
					reverse: true,
					limit,
				})
				.values(),
		];
	}

	async files({ offset = 0 } = {}) {
		this.#authorize();
		return this.env.TEDIX.outputVersions(slot, { view: "list", offset });
	}

	history({ month, before } = {}) {
		this.#authorize();
		if (!validMonth(month) || (before !== undefined && !isSequence(before)))
			throw new Error("Invalid month or history cursor");
		const events = this.#history(month, before, 21);
		return {
			events: events.slice(0, 20).map(({ files, ...event }) => event),
			nextBefore: events.length > 20 ? events[19].sequence : null,
		};
	}

	async savedFiles({ month, sequence } = {}) {
		this.#authorize();
		if (!validMonth(month) || !isSequence(sequence))
			throw new Error("Invalid month or event");
		const files = this.kv.get(eventKey(month, sequence))?.files ?? [];
		if (!files.length) return [];
		const { files: readable } = await this.env.TEDIX.outputVersions(slot, {
			view: "resolve",
			files: files.map(({ outputId, revisionId }) => ({
				outputId,
				revisionId,
			})),
		});
		const allowed = new Set(readable.map(({ revisionId }) => revisionId));
		return files.map(({ title, ...file }) =>
			allowed.has(file.revisionId)
				? { ...file, title }
				: { kind: file.kind, unavailable: true },
		);
	}

	async change({ month, expectedSequence, action, name, reason, files } = {}) {
		this.#authorize(true);
		const copy = this.env.CONFIG.settings.copy;
		if (
			!validMonth(month) ||
			!isSequence(expectedSequence) ||
			!["close", "correct", "reopen"].includes(action)
		)
			throw new Error("Invalid month close change");
		const latest = () => this.#history(month, undefined, 1)[0];
		const previous = latest();
		const closed = previous && previous.action !== "reopen";
		if (
			(previous?.sequence ?? 0) !== expectedSequence ||
			(action === "close" ? closed : !closed)
		)
			return { error: copy.stale };
		const note = typeof reason === "string" ? reason.trim() : "";
		if (note.length > 400 || (action !== "close" && !note))
			return { error: copy.reasonRequired };
		const label = typeof name === "string" ? name.trim() : "";
		let pinned;
		if (action !== "reopen") {
			if (
				!label ||
				label.length > 80 ||
				!Array.isArray(files) ||
				files.length < 3 ||
				files.length > 52
			)
				return { error: copy.selectionRequired };
			// Pinning keeps these versions when auto-saves are cleaned up later.
			const result = await this.env.TEDIX.outputVersions(slot, {
				view: "pin",
				files,
			});
			const byRevision = new Map(
				result.files.map((file) => [file.revisionId, file]),
			);
			const resolved = files.map(({ outputId, revisionId }) => {
				const file = byRevision.get(revisionId);
				return file?.outputId === outputId && file.status === "active"
					? file
					: null;
			});
			if (
				new Set(files.map(({ outputId }) => outputId)).size !== files.length ||
				resolved[0]?.kind !== "sheet" ||
				resolved[1]?.kind !== "document" ||
				!resolved.slice(2).every((file) => file?.kind === "upload")
			)
				return { error: copy.selectionUnavailable };
			pinned = resolved.map(
				({ outputId, revisionId, title, revision, kind, folder }) => ({
					outputId,
					revisionId,
					title,
					revision,
					kind,
					folder: folder ?? null,
				}),
			);
		}
		// Capability reads may yield: fence again before the single durable append.
		if ((latest()?.sequence ?? 0) !== expectedSequence)
			return { error: copy.stale };
		const sequence = expectedSequence + 1;
		this.kv.put(eventKey(month, sequence), {
			sequence,
			action,
			name: pinned ? label : previous.name,
			reason: note,
			at: new Date().toISOString(),
			actor: this.env.CALLER.principal,
			...(pinned ? { files: pinned } : {}),
		});
		return { sequence };
	}
}
