const imageTypes = ["image/png", "image/jpeg", "image/webp"];
const chunkSize = 48_000;
const maxChunks = 30;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const outcomes = ["accepted", "declined"];
const fail = (error) => ({ error });

function validText(text, max) {
	return (
		typeof text === "string" &&
		text.length <= max &&
		text.isWellFormed() &&
		Boolean(text.trim())
	);
}

function anchorFor(source, anchor) {
	if (source.kind === "text") {
		const { start, end } = anchor;
		if (
			!Number.isInteger(start) ||
			!Number.isInteger(end) ||
			start < 0 ||
			end > source.body.length ||
			end <= start
		)
			return null;
		const quote = source.body.slice(start, end);
		return validText(quote, 500) ? { start, end, quote } : null;
	}
	const { x, y, width, height } = anchor;
	if (
		![x, y, width, height].every(Number.isInteger) ||
		x < 0 ||
		y < 0 ||
		width < 1 ||
		height < 1 ||
		x + width > 10000 ||
		y + height > 10000
	)
		return null;
	return { x, y, width, height };
}

function mapAnchor(point, current) {
	if (point.revision === current.revision) return point.anchor;
	if (point.kind === "image")
		return point.digest === current.digest ? point.anchor : null;
	const { quote } = point.anchor;
	const start = current.body.indexOf(quote);
	if (start < 0 || current.body.indexOf(quote, start + 1) >= 0) return null;
	return { start, end: start + quote.length, quote };
}

export class App {
	constructor(ctx, env) {
		this.storage = ctx.storage;
		this.settings = env.CONFIG.settings;
		this.caller = env.CALLER;
	}

	#access() {
		const { principal, actorUserId, role, preview } = this.caller;
		if (preview || !["owner", "build", "use"].includes(role)) return null;
		if (principal.kind === "user" && principal.id === actorUserId) {
			const person = this.settings.people.find(({ id }) => id === actorUserId);
			return (
				person && {
					name: person.name,
					id: actorUserId,
					kind: "user",
					designer: this.settings.designerId === actorUserId,
				}
			);
		}
		if (!["tedi", "external_agent"].includes(principal.kind)) return null;
		const agent = (this.settings.reviewAgents ?? []).find(
			({ kind, id }) => kind === principal.kind && id === principal.id,
		);
		return agent && { ...agent, designer: false };
	}

	#rows(sql, ...params) {
		return this.storage.sql.exec(sql, ...params).toArray();
	}

	#init() {
		this.#rows(`CREATE TABLE IF NOT EXISTS review_sources (
			slot INTEGER NOT NULL, revision INTEGER NOT NULL, mime TEXT NOT NULL,
			body TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (slot, revision)
		)`);
		this.#rows(`CREATE TABLE IF NOT EXISTS review_points (
			id TEXT PRIMARY KEY, point TEXT NOT NULL, decision TEXT NOT NULL DEFAULT ''
		)`);
	}

	#hasPacket() {
		return (
			this.#rows(
				"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'review_sources'",
			).length > 0
		);
	}

	#file(slot) {
		return Number.isInteger(slot) ? this.settings.files[slot] : undefined;
	}

	#source(slot, revision, withBody = true) {
		if (!this.#file(slot)) return null;
		const fields = withBody
			? "revision, mime, body, digest"
			: "revision, mime, digest";
		const [row] =
			revision === undefined
				? this.#rows(
						`SELECT ${fields} FROM review_sources WHERE slot = ? ORDER BY revision DESC LIMIT 1`,
						slot,
					)
				: this.#rows(
						`SELECT ${fields} FROM review_sources WHERE slot = ? AND revision = ?`,
						slot,
						revision,
					);
		return row && { ...row, kind: this.#file(slot).kind };
	}

	list() {
		const actor = this.#access();
		if (!actor) return fail("denied");
		const exists = this.#hasPacket();
		const current = this.settings.files.map(({ kind }, slot) =>
			exists ? this.#source(slot, undefined, kind === "text") : null,
		);
		const files = this.settings.files.map(({ name, kind }, slot) => ({
			slot,
			name,
			kind,
			revision: current[slot]?.revision ?? 0,
		}));
		const rows = exists
			? this.#rows(
					"SELECT point, decision FROM review_points ORDER BY rowid DESC",
				)
			: [];
		const points = rows.map(({ point, decision }) => {
			const saved = JSON.parse(point);
			return {
				...saved,
				decision,
				mapped: mapAnchor(saved, current[saved.slot]),
			};
		});
		return { designer: actor.designer, files, points };
	}

	read({ slot, revision } = {}) {
		if (!this.#access()) return fail("denied");
		if (!Number.isInteger(revision) || revision < 1) return fail("invalid");
		const source = this.#hasPacket() && this.#source(slot, revision);
		return source
			? { kind: source.kind, mime: source.mime, body: source.body }
			: fail("missing");
	}

	stageImage({ slot, upload, index, chunk } = {}) {
		if (!this.#access()?.designer) return fail("denied");
		if (
			this.#file(slot)?.kind !== "image" ||
			typeof upload !== "string" ||
			!uuid.test(upload) ||
			!Number.isInteger(index) ||
			index < 0 ||
			index >= maxChunks ||
			typeof chunk !== "string" ||
			chunk.length < 4 ||
			chunk.length > chunkSize ||
			chunk.length % 4 !== 0 ||
			!/^[A-Za-z0-9+/]+={0,2}$/.test(chunk)
		)
			return fail("invalid");
		const key = `image:${slot}:${index}`;
		this.storage.kv.put(key, { upload, chunk });
		return {};
	}

	async replace({ slot, expected, text, image } = {}) {
		if (!this.#access()?.designer) return fail("denied");
		const file = this.#file(slot);
		if (!file || !Number.isInteger(expected) || expected < 0)
			return fail("invalid");
		let mime = "text/plain";
		let body;
		let digest = "";
		const stagedKeys = [];
		if (file.kind === "image") {
			if (
				!imageTypes.includes(image?.mime) ||
				!Number.isInteger(image.count) ||
				image.count < 1 ||
				image.count > maxChunks
			)
				return fail("invalid");
			const parts = [];
			for (let index = 0; index < image.count; index++) {
				const key = `image:${slot}:${index}`;
				const staged = this.storage.kv.get(key);
				if (!staged || staged.upload !== image.upload) return fail("changed");
				if (
					index < image.count - 1 &&
					(staged.chunk.length !== chunkSize || staged.chunk.endsWith("="))
				)
					return fail("invalid");
				parts.push(staged.chunk);
				stagedKeys.push(key);
			}
			mime = image.mime;
			body = parts.join("");
			digest = Array.from(
				new Uint8Array(
					await crypto.subtle.digest(
						"SHA-256",
						new TextEncoder().encode(`${mime}:${body}`),
					),
				),
			)
				.map((byte) => byte.toString(16).padStart(2, "0"))
				.join("");
		} else {
			if (!validText(text, 12000)) return fail("invalid");
			body = text.replace(/\r\n?/g, "\n");
		}
		return this.storage.transactionSync(() => {
			this.#init();
			const current = this.#source(slot, undefined, false)?.revision ?? 0;
			if (current !== expected) return fail("changed");
			if (current >= 30) return fail("limit");
			this.#rows(
				"INSERT INTO review_sources VALUES (?, ?, ?, ?, ?)",
				slot,
				current + 1,
				mime,
				body,
				digest,
			);
			for (const key of stagedKeys) {
				if (this.storage.kv.get(key)?.upload === image.upload)
					this.storage.kv.delete(key);
			}
			return { revision: current + 1 };
		});
	}

	comment({ id, slot, revision, anchor, text } = {}) {
		const actor = this.#access();
		if (!actor) return fail("denied");
		if (
			typeof id !== "string" ||
			!uuid.test(id) ||
			!validText(text, 1000) ||
			!Number.isInteger(revision) ||
			revision < 1 ||
			!anchor ||
			typeof anchor !== "object"
		)
			return fail("invalid");
		if (!this.#hasPacket()) return fail("changed");
		return this.storage.transactionSync(() => {
			const [existing] = this.#rows(
				"SELECT point FROM review_points WHERE id = ?",
				id,
			);
			if (existing) {
				const point = JSON.parse(existing.point);
				const matchesAnchor = Object.keys(point.anchor).every(
					(key) => key === "quote" || point.anchor[key] === anchor[key],
				);
				return point.actorId === actor.id &&
					point.actorKind === actor.kind &&
					point.slot === slot &&
					point.revision === revision &&
					point.text === text.trim() &&
					matchesAnchor
					? { id }
					: fail("changed");
			}
			const source = this.#source(
				slot,
				undefined,
				this.#file(slot)?.kind === "text",
			);
			if (!source || source.revision !== revision) return fail("changed");
			const selected = anchorFor(source, anchor);
			if (!selected) return fail("invalid");
			if (
				this.#rows("SELECT count(*) AS total FROM review_points")[0].total >=
				200
			)
				return fail("limit");
			const point = {
				id,
				slot,
				revision,
				kind: source.kind,
				digest: source.digest,
				anchor: selected,
				text: text.trim(),
				author: actor.name,
				actorId: actor.id,
				actorKind: actor.kind,
			};
			this.#rows(
				"INSERT INTO review_points (id, point) VALUES (?, ?)",
				id,
				JSON.stringify(point),
			);
			return { id };
		});
	}

	decide({ id, decision } = {}) {
		if (!this.#access()?.designer) return fail("denied");
		if (typeof id !== "string" || !outcomes.includes(decision))
			return fail("invalid");
		if (!this.#hasPacket()) return fail("missing");
		return this.storage.transactionSync(() => {
			const [saved] = this.#rows(
				"SELECT decision FROM review_points WHERE id = ?",
				id,
			);
			if (!saved) return fail("missing");
			if (saved.decision && saved.decision !== decision) return fail("changed");
			this.#rows(
				"UPDATE review_points SET decision = ? WHERE id = ?",
				decision,
				id,
			);
			return {};
		});
	}
}
