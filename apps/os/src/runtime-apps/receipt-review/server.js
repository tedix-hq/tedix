const slot = "workspace_files";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const amountPattern = /^-?\d{1,12}(?:\.\d{1,6})?$/;
const rowKey = (id) => "receipt:" + id;
const receiptVersion = (row) => row.id + ":" + row.corrections.length;

function text(value, max) {
	if (typeof value !== "string" || value.trim().length > max)
		throw new Error("Check the length of the receipt details.");
	return value.trim();
}

function details(input = {}) {
	const merchant = text(input.merchant ?? "", 120);
	const amount = text(input.amount ?? "", 20);
	const currency = text(input.currency ?? "", 3).toUpperCase();
	const date = text(input.date ?? "", 10);
	if (amount && !amountPattern.test(amount))
		throw new Error("Enter a decimal amount or leave it blank.");
	if (currency && !/^[A-Z]{3}$/.test(currency))
		throw new Error(
			"Enter the three-letter currency code printed on the receipt.",
		);
	if (date && !validDate(date)) throw new Error("Enter a valid receipt date.");
	return { merchant, amount, currency, date };
}

function validDate(date) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith("0000"))
		return false;
	const value = new Date(date + "T00:00:00Z");
	return (
		!Number.isNaN(value.getTime()) && value.toISOString().slice(0, 10) === date
	);
}

function units(amount) {
	const [whole, fraction = ""] = amount.replace(/^-/, "").split(".");
	const value = BigInt(whole + fraction.padEnd(6, "0"));
	return amount.startsWith("-") ? -value : value;
}

function totalText({ value, precision }) {
	const sign = value < 0n ? "-" : "";
	const digits = (value < 0n ? -value : value).toString().padStart(7, "0");
	return (
		sign +
		digits.slice(0, -6) +
		(precision ? "." + digits.slice(-6).slice(0, precision) : "")
	);
}

function photoKeys(row) {
	const { merchant, amount, currency, date } = row.details;
	const merchantName = merchant.toLowerCase().replace(/\s+/g, " ");
	const keys = row.photos.flatMap(({ fingerprint }) =>
		fingerprint ? ["photo:" + fingerprint] : [],
	);
	if (merchantName && amount && currency && date)
		keys.push(
			JSON.stringify([merchantName, date, units(amount).toString(), currency]),
		);
	return [...new Set(keys)];
}

function groupRows(rows) {
	const groups = new Map();
	for (const row of rows) {
		for (const key of photoKeys(row)) {
			if (!groups.has(key)) groups.set(key, []);
			groups.get(key).push(row);
		}
	}
	return groups;
}

function possibleCopies(row, groups) {
	const others = new Map();
	for (const key of photoKeys(row)) {
		for (const candidate of groups.get(key) ?? []) {
			if (candidate.id === row.id) continue;
			const exact = key.startsWith("photo:");
			if (exact || !others.has(candidate.id)) {
				others.set(candidate.id, {
					id: candidate.id,
					contributor: candidate.contributor,
					photo: exact
						? candidate.photos.find(
								({ fingerprint }) => fingerprint === key.slice(6),
							)
						: candidate.photos.at(-1),
					reason: exact
						? "Same photo bytes"
						: "Same merchant, date, amount and currency",
					excluded: candidate.status === "excluded",
					resolved:
						row.separateFrom.includes(receiptVersion(candidate)) ||
						candidate.separateFrom.includes(receiptVersion(row)),
					receiptVersion: receiptVersion(candidate),
				});
			}
		}
	}
	return [...others.values()];
}

function unresolved(copies) {
	return copies.filter((copy) => !copy.resolved && !copy.excluded);
}

export class App {
	constructor(ctx, env) {
		this.kv = ctx.storage.kv;
		this.env = env;
	}

	#caller() {
		const { principal, role, preview, actorUserId } = this.env.CALLER;
		const actor =
			principal.kind === "tedi"
				? "tedi:" + principal.id
				: actorUserId && ["user", "external_agent"].includes(principal.kind)
					? "user:" + actorUserId
					: null;
		if (!actor || preview || !["owner", "build", "use"].includes(role))
			throw new Error("Open Receipt review from a workspace you can use.");
		return { actor, canReview: role === "owner" || role === "build" };
	}

	#rows() {
		const rows = [];
		for (const [, row] of this.kv.list({ prefix: "receipt:" })) {
			rows.push(row);
		}
		return rows;
	}

	#current(id, version, authorize) {
		if (typeof id !== "string" || !uuid.test(id))
			throw new Error("Choose a receipt row.");
		const row = this.kv.get(rowKey(id));
		if (!row || !authorize(row))
			throw new Error("This receipt row is unavailable.");
		if (row.version !== version)
			throw new Error("The receipt changed. Refresh and try again.");
		return row;
	}

	#save(row, change) {
		const version = row.version + 1;
		this.kv.put(rowKey(row.id), { ...row, ...change, version });
		return { id: row.id, version };
	}

	async #photo(photo, view = "resolve") {
		if (
			!photo ||
			![photo.outputId, photo.revisionId].every(
				(id) => typeof id === "string" && uuid.test(id),
			)
		)
			throw new Error("Choose an uploaded photo from this workspace.");
		const { outputId, revisionId } = photo;
		const result = await this.env.TEDIX.outputVersions(slot, {
			view,
			files: [{ outputId, revisionId }],
		});
		const file = result.files.find(
			(entry) => entry.outputId === outputId && entry.revisionId === revisionId,
		);
		if (file?.kind !== "upload" || file.status !== "active")
			throw new Error("The photo is unavailable in this workspace.");
		return {
			outputId,
			revisionId,
			revision: file.revision,
			title: file.title,
			...(typeof photo.fingerprint === "string" &&
				/^[0-9a-f]{64}$/.test(photo.fingerprint) && {
					fingerprint: photo.fingerprint,
				}),
		};
	}

	list({ offset = 0 } = {}) {
		const { actor, canReview } = this.#caller();
		if (!Number.isSafeInteger(offset) || offset < 0)
			throw new Error("Invalid receipt page.");
		const rows = this.#rows()
			.filter((row) => canReview || row.actor === actor)
			.sort(
				(a, b) => b.submittedAt - a.submittedAt || a.id.localeCompare(b.id),
			);
		const groups = canReview ? groupRows(rows) : null;
		const totals = new Map();
		let counted = 0;
		if (groups) {
			for (const row of rows) {
				if (
					row.status !== "reviewed" ||
					unresolved(possibleCopies(row, groups)).length
				)
					continue;
				const { amount, currency } = row.details;
				const running = totals.get(currency) ?? { value: 0n, precision: 0 };
				running.value += units(amount);
				running.precision = Math.max(
					running.precision,
					(amount.split(".")[1] ?? "").length,
				);
				totals.set(currency, running);
				counted++;
			}
		}
		return {
			canReview,
			counted,
			pending: rows.filter((row) => row.status !== "excluded").length - counted,
			totals: [...totals]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([currency, total]) => ({ currency, amount: totalText(total) })),
			nextOffset: rows.length > offset + 12 ? offset + 12 : null,
			rows: rows
				.slice(offset, offset + 12)
				.map(({ actor: owner, separateFrom, ...row }) => {
					const copies = groups
						? possibleCopies({ ...row, separateFrom }, groups)
						: [];
					const pendingCopies = unresolved(copies);
					return {
						...row,
						own: owner === actor,
						copies,
						pendingCopyIds: pendingCopies.map(({ id }) => id).sort(),
					};
				}),
		};
	}

	async submit({ contributor, photo, details: input } = {}) {
		const { actor } = this.#caller();
		const name = text(contributor, 80);
		if (!name) throw new Error("Enter your name.");
		const receipt = details(input);
		const original = await this.#photo(photo);
		const id = original.revisionId;
		const existing = this.kv.get(rowKey(id));
		if (existing) {
			if (existing.actor !== actor)
				throw new Error("This photo is already in review.");
			return { id, version: existing.version };
		}
		this.kv.put(rowKey(id), {
			id,
			actor,
			contributor: name,
			submittedAt: Date.now(),
			version: 1,
			status: "pending",
			details: receipt,
			photos: [original],
			corrections: [],
			request: null,
			reply: null,
			separateFrom: [],
		});
		return { id, version: 1 };
	}

	async reply({ id, version, note = "", photo, details: input } = {}) {
		const { actor } = this.#caller();
		const isOwner = (row) => row.actor === actor;
		const row = this.#current(id, version, isOwner);
		if (row.status !== "requested")
			throw new Error("This row has no open correction request.");
		const message = text(note, 400);
		const receipt = details({ ...row.details, ...input });
		const retake = photo ? await this.#photo(photo) : null;
		if (
			!message &&
			!retake &&
			Object.keys(receipt).every((key) => receipt[key] === row.details[key])
		)
			throw new Error("Add a reply, corrected details or a new photo.");
		return this.#save(this.#current(id, version, isOwner), {
			status: "replied",
			reply: { note: message, photo: retake, details: receipt },
		});
	}

	async review({ id, version, action, reason = "", duplicateIds } = {}) {
		if (!this.#caller().canReview)
			throw new Error("Only workspace reviewers can review receipts.");
		const current = () => this.#current(id, version, () => true);
		const row = current();
		if (action === "request" && ["pending", "reviewed"].includes(row.status)) {
			const request = text(reason, 400);
			if (!request) throw new Error("Say what needs correcting.");
			return this.#save(row, {
				status: "requested",
				request,
				separateFrom: [],
			});
		}
		if (action === "match" && row.status === "replied") {
			const { reply, request } = row;
			const photo = reply.photo ? await this.#photo(reply.photo, "pin") : null;
			return this.#save(current(), {
				status: "pending",
				details: reply.details,
				photos: photo ? [...row.photos, photo] : row.photos,
				corrections: [
					...row.corrections,
					{ request, previousDetails: row.details, ...reply },
				],
				request: null,
				reply: null,
				separateFrom: [],
			});
		}
		if (action === "reopen" && row.status === "excluded")
			return this.#save(row, { status: "pending", separateFrom: [] });
		if (
			["approve", "separate", "exclude"].includes(action) &&
			["pending", "reviewed"].includes(row.status)
		) {
			if (action !== "exclude") {
				const { amount, currency, date } = row.details;
				if (!amount || !currency || !date)
					throw new Error(
						"Amount, currency and date must be supplied before review.",
					);
				await this.#photo(row.photos[0], "pin");
				current();
			}
			const pending = unresolved(possibleCopies(row, groupRows(this.#rows())));
			const pendingIds = pending.map(({ id }) => id).sort();
			if (
				action !== "approve" &&
				(!pendingIds.length ||
					!Array.isArray(duplicateIds) ||
					pendingIds.length !== duplicateIds.length ||
					!pendingIds.every((id, index) => id === duplicateIds[index]))
			)
				throw new Error(
					"The possible copies changed. Refresh and compare them again.",
				);
			if (action === "approve" && pendingIds.length)
				throw new Error(
					"Compare the possible copies before counting this receipt.",
				);
			return this.#save(row, {
				status: action === "exclude" ? "excluded" : "reviewed",
				separateFrom:
					action === "separate"
						? [
								...new Set([
									...row.separateFrom,
									...pending.map((copy) => copy.receiptVersion),
								]),
							]
						: row.separateFrom,
			});
		}
		throw new Error(
			"This action is unavailable for the receipt’s current status.",
		);
	}
}
