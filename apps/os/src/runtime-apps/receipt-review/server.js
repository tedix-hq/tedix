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
	return [...new Set(keys)].map((key) =>
		row.split ? `${key}:draft:${row.actor}` : key,
	);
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
								({ fingerprint }) => fingerprint === key.slice(6, 70),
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

const ratePattern = /^\d{1,6}(?:\.\d{1,6})?$/;

function tripSettings(config) {
	const trip = config?.settings?.trip;
	if (!trip) return null;
	const { currency, minorDigits, people } = trip;
	if (
		!/^[A-Z]{3}$/.test(currency) ||
		![0, 2, 3].includes(minorDigits) ||
		!Array.isArray(people) ||
		people.length < 2 ||
		people.length > 20 ||
		people.some((name) => !name || text(name, 80) !== name) ||
		new Set(people.map((name) => name.toLowerCase())).size !== people.length
	)
		throw new Error(
			"Configure the trip currency and at least two distinct traveller names.",
		);
	return trip;
}

function splitDetails(trip, split, receipt) {
	const { payer, shares, rate } = split ?? {};
	if (
		!receipt.amount ||
		!receipt.currency ||
		!receipt.date ||
		units(receipt.amount) <= 0n
	)
		throw new Error("Enter a positive receipt amount, currency and date.");
	if (
		!trip.people.includes(payer) ||
		!Array.isArray(shares) ||
		!shares.length ||
		shares.length > trip.people.length ||
		new Set(shares).size !== shares.length ||
		shares.some((name) => !trip.people.includes(name))
	)
		throw new Error(
			"Choose who paid and at least one person who shares the receipt.",
		);
	if (
		typeof rate !== "string" ||
		!ratePattern.test(rate) ||
		units(rate) <= 0n ||
		(receipt.currency === trip.currency && units(rate) !== 1_000_000n)
	)
		throw new Error(
			"Enter a positive rate to the trip currency (1 for the same currency).",
		);
	return {
		payer,
		shares: trip.people.filter((name) => shares.includes(name)),
		rate,
	};
}

function tripBalance(trip, rows) {
	const places = trip.minorDigits;
	const divisor = 10n ** BigInt(12 - places);
	const format = (minor) =>
		totalText({ value: minor * 10n ** BigInt(6 - places), precision: places });
	const balances = new Map(trip.people.map((name) => [name, 0n]));
	let total = 0n;
	const expenses = rows.map((row) => {
		const { payer, shares, rate } = splitDetails(trip, row.split, row.details);
		const converted =
			(units(row.details.amount) * units(rate) + divisor / 2n) / divisor;
		const count = BigInt(shares.length);
		balances.set(payer, balances.get(payer) + converted);
		shares.forEach((name, index) => {
			const share =
				converted / count + (BigInt(index) < converted % count ? 1n : 0n);
			balances.set(name, balances.get(name) - share);
		});
		total += converted;
		return { id: row.id, version: row.version, converted: format(converted) };
	});
	const debtors = [...balances].filter(([, value]) => value < 0n);
	const creditors = [...balances].filter(([, value]) => value > 0n);
	const transfers = [];
	let debtor = 0;
	let creditor = 0;
	while (debtor < debtors.length && creditor < creditors.length) {
		const [from, owes] = debtors[debtor];
		const [to, due] = creditors[creditor];
		const amount = -owes < due ? -owes : due;
		transfers.push({ from, to, amount: format(amount) });
		debtors[debtor][1] += amount;
		creditors[creditor][1] -= amount;
		if (!debtors[debtor][1]) debtor++;
		if (!creditors[creditor][1]) creditor++;
	}
	return { total: format(total), expenses, transfers };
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

	#tripRows(actor) {
		return this.#rows()
			.filter(
				(row) => row.actor === actor && row.split && row.status !== "excluded",
			)
			.sort(
				(a, b) => a.submittedAt - b.submittedAt || a.id.localeCompare(b.id),
			);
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
		const trip = tripSettings(this.env.CONFIG);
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
			...(trip && {
				trip: {
					currency: trip.currency,
					...tripBalance(trip, this.#tripRows(actor)),
				},
			}),
			nextOffset: rows.length > offset + 12 ? offset + 12 : null,
			rows: rows
				.slice(offset, offset + 12)
				.map(({ actor: owner, separateFrom, ...row }) => {
					const copies = groups
						? possibleCopies({ ...row, actor: owner, separateFrom }, groups)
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

	async submit({ contributor, photo, details: input, split } = {}) {
		const { actor } = this.#caller();
		const trip = tripSettings(this.env.CONFIG);
		const name = text(contributor, 80);
		if (!name) throw new Error("Enter your name.");
		const receipt = details(input);
		const shared = trip ? splitDetails(trip, split, receipt) : null;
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
			...(shared && { split: shared }),
			photos: [original],
			corrections: [],
			request: null,
			reply: null,
			separateFrom: [],
		});
		return { id, version: 1 };
	}

	correctTrip({ id, version, amount, reason } = {}) {
		const { actor } = this.#caller();
		const trip = tripSettings(this.env.CONFIG);
		const row = this.#current(id, version, (item) => item.actor === actor);
		if (!trip || !row.split || !["pending", "reviewed"].includes(row.status))
			throw new Error(
				"This trip receipt cannot be edited in its current state.",
			);
		const receipt = details({ ...row.details, amount });
		const note = text(reason ?? "", 400);
		splitDetails(trip, row.split, receipt);
		if (!note || units(receipt.amount) === units(row.details.amount))
			throw new Error("Enter a different amount and explain the correction.");
		return this.#save(row, {
			status: "pending",
			details: receipt,
			separateFrom: [],
			corrections: [
				...row.corrections,
				{
					request: null,
					previousDetails: row.details,
					details: receipt,
					note,
					photo: null,
					actor,
					savedAt: Date.now(),
				},
			],
		});
	}

	async prepareTrip({ versions } = {}) {
		const { actor, canReview } = this.#caller();
		const trip = tripSettings(this.env.CONFIG);
		if (!trip)
			throw new Error(
				"This workspace app is not configured for trip expenses.",
			);
		const rows = this.#tripRows(actor);
		if (!rows.length || rows.length > 100)
			throw new Error("A trip review needs between 1 and 100 receipts.");
		const canonical = rows.map(({ id, version }) => ({ id, version }));
		if (
			!Array.isArray(versions) ||
			versions.length !== canonical.length ||
			canonical.some(
				({ id, version }, index) =>
					versions[index]?.id !== id || versions[index]?.version !== version,
			)
		)
			throw new Error(
				"Receipts changed. Refresh and review the new transfers before sending.",
			);
		const check = () => {
			const current = this.#tripRows(actor);
			const groups = groupRows(current);
			if (
				JSON.stringify(current.map(({ id, version }) => ({ id, version }))) !==
				JSON.stringify(canonical)
			)
				throw new Error(
					"Receipts changed. Refresh and review the new transfers before sending.",
				);
			if (
				current.some(
					(row) =>
						!["pending", "reviewed"].includes(row.status) ||
						unresolved(possibleCopies(row, groups)).length,
				)
			)
				throw new Error(
					"Resolve open corrections and possible copies in Receipt Review before sending.",
				);
		};
		check();
		for (const row of rows) {
			for (const photo of row.photos)
				await this.#photo(photo, canReview ? "pin" : "resolve");
		}
		const { currency, total, transfers, expenses } = {
			...trip,
			...tripBalance(trip, rows),
		};
		const ledger = rows.map((row, index) => [
			`Receipt ${index + 1} · v${row.corrections.length + 1}`,
			row.details.merchant,
			row.details.date,
			row.details.amount,
			row.details.currency,
			row.split.rate,
			expenses[index].converted,
			row.split.payer,
			row.split.shares.join(", "),
		]);
		const paragraph = (text) => ({ type: "paragraph", text });
		const blocks = [
			paragraph(
				`Total: ${currency} ${total}. Review the receipt ledger and these suggested transfers. This request does not move money.`,
			),
			...transfers.map(({ from, to, amount }) =>
				paragraph(`${from} owes ${to} ${currency} ${amount}.`),
			),
			...(!transfers.length ? [paragraph("No transfers are needed.")] : []),
		];
		for (const [index, row] of rows.entries()) {
			blocks.push(
				paragraph(
					`${ledger[index][0]} · ${row.details.merchant || row.details.date}`,
				),
			);
			row.photos.forEach(({ outputId, revision }, photoIndex) =>
				blocks.push(
					paragraph(
						`[Open receipt photo ${photoIndex + 1}, file version ${revision}](/outputs/${outputId}?sourceVersion=${revision})`,
					),
				),
			);
			for (const { previousDetails, details, note } of row.corrections) {
				blocks.push(
					paragraph(
						`Correction: ${previousDetails.currency} ${previousDetails.amount} → ${details.currency} ${details.amount}${note ? ` · ${note}` : ""}`,
					),
				);
			}
		}
		const snapshot = {
			claim: { kind: "document", blocks },
			ledger: {
				kind: "sheet",
				columns: [
					"Receipt version",
					"Merchant",
					"Date",
					"Original amount",
					"Original currency",
					`${currency} per original unit`,
					`Converted (${currency})`,
					"Paid by",
					"Shared by",
				],
				// Treat receipt and traveller input as text, even when it resembles a formula.
				rows: ledger.map((line) =>
					line.map((cell) => (cell.startsWith("=") ? " " + cell : cell)),
				),
			},
		};
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(JSON.stringify([canonical, snapshot])),
		);
		const key = Array.from(new Uint8Array(digest), (byte) =>
			byte.toString(16).padStart(2, "0"),
		).join("");
		check();
		return {
			...snapshot,
			key,
			subject: `Approve trip expenses of ${currency} ${total} (snapshot ${key.slice(0, 12)})?`,
		};
	}

	async reply({ id, version, note = "", photo, details: input } = {}) {
		const { actor } = this.#caller();
		const isOwner = (row) => row.actor === actor;
		const row = this.#current(id, version, isOwner);
		if (row.status !== "requested")
			throw new Error("This row has no open correction request.");
		const message = text(note, 400);
		const receipt = details({ ...row.details, ...input });
		if (row.split) {
			const trip = tripSettings(this.env.CONFIG);
			if (!trip)
				throw new Error(
					"Restore the trip settings before correcting this receipt.",
				);
			if (receipt.currency !== row.details.currency)
				throw new Error(
					"Keep the receipt currency paired with its stated rate.",
				);
			splitDetails(trip, row.split, receipt);
		}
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
