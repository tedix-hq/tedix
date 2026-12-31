import { readCsv } from "@tedix/api-contract/utils/office-csv";

export const limits = {
	rows: 500,
	csvBytes: 1024 * 1024,
	receiptBytes: 20 * 1024 * 1024,
};

type FileRow = { name: string; digest: string };
type SourceRow = { line: number; reference: string; cents: number | null };
type Receipt = FileRow & { id: number; entries: SourceRow[] };

function csvRows(text: string, columns: string[], source: string) {
	const result = readCsv(
		new TextEncoder().encode(text),
		{ rows: limits.rows + 2, columns: 32 },
		true,
	);
	if (result.kind !== "sheet" || result.truncated)
		throw new Error(
			`${source}: use at most ${limits.rows} rows and 32 columns.`,
		);
	const [header = [], ...rows] = result.sheets[0]!.rows;
	const names = header.map((name) =>
		String(name ?? "")
			.trim()
			.toLowerCase(),
	);
	const positions = columns.map((name) => names.indexOf(name));
	if (
		positions.some(
			(index, i) => index < 0 || names.lastIndexOf(columns[i]!) !== index,
		)
	)
		throw new Error(
			`${source}: include one column each for ${columns.join(", ")}.`,
		);
	if (rows.length > limits.rows)
		throw new Error(`${source}: use at most ${limits.rows} rows.`);
	return rows.flatMap((row, index) =>
		row.some((value) => String(value ?? "").trim())
			? [
					{
						line: index + 2,
						values: positions.map((position) =>
							String(row[position] ?? "").trim(),
						),
					},
				]
			: [],
	);
}

function amountCents(value: string, allowNegative = false) {
	const amount =
		/^(?<sign>-?)(?<whole>\d{1,10})(?:\.(?<fraction>\d{1,2}))?$/.exec(
			value,
		)?.groups;
	if (!amount || (!allowNegative && amount.sign)) return null;
	const cents =
		Number(amount.whole) * 100 + Number((amount.fraction ?? "").padEnd(2, "0"));
	return cents > 0 ? cents : null;
}

export function prepareMonth(
	bankCsv: string,
	registerCsv: string,
	files: FileRow[],
	labels: { bank: string; register: string },
) {
	const bank = csvRows(bankCsv, ["reference", "amount"], labels.bank).map(
		({ line, values: [reference = "", amount = ""] }) => ({
			line,
			reference,
			cents: amountCents(amount, true),
		}),
	);
	const register = csvRows(
		registerCsv,
		["filename", "reference", "amount"],
		labels.register,
	).map(({ line, values: [name = "", reference = "", amount = ""] }) => ({
		line,
		name,
		reference,
		cents: amountCents(amount),
	}));
	const receipts = files.map((file, id) => ({
		...file,
		id,
		entries: register.filter((row) => row.name === file.name),
	}));
	const groups = Map.groupBy(receipts, (receipt) => receipt.digest);
	const ambiguousNames = new Set(
		[...Map.groupBy(receipts, (receipt) => receipt.name)]
			.filter(
				([, sameName]) =>
					new Set(sameName.map(({ digest }) => digest)).size > 1,
			)
			.map(([name]) => name),
	);
	return {
		bank,
		receipts,
		ambiguousNames,
		duplicates: [...groups].filter(([, copies]) => copies.length > 1),
		unselected: register.filter(
			(row) => !files.some((file) => file.name === row.name),
		),
	};
}

type Month = ReturnType<typeof prepareMonth>;

export function reconcile(
	month: Month,
	keptCopies: ReadonlyMap<string, number>,
) {
	const pending = new Set<string>();
	const excluded = new Set<number>();
	for (const [digest, copies] of month.duplicates) {
		const kept = keptCopies.get(digest);
		if (copies.some(({ id }) => id === kept)) {
			for (const { id } of copies) if (id !== kept) excluded.add(id);
		} else pending.add(digest);
	}
	const active = month.receipts.filter(({ id }) => !excluded.has(id));
	const byReference = new Map<string, Set<Receipt>>();
	for (const receipt of active) {
		for (const { reference } of receipt.entries) {
			if (!reference) continue;
			const candidates = byReference.get(reference) ?? new Set<Receipt>();
			candidates.add(receipt);
			byReference.set(reference, candidates);
		}
	}
	const bankByReference = Map.groupBy(month.bank, ({ reference }) => reference);
	const unselectedRefs = new Set(
		month.unselected.map(({ reference }) => reference),
	);
	let totalCents = 0;
	let matched = 0;
	const bankExceptions = month.bank.flatMap((row) => {
		const candidates = [...(byReference.get(row.reference) ?? [])];
		const [candidate] = candidates;
		const [entry] = candidate?.entries ?? [];
		const exception = (reason: string) => [{ ...row, candidates, reason }];
		if (!row.reference || row.cents === null) return exception("bankInvalid");
		if (bankByReference.get(row.reference)!.length > 1)
			return exception("bankRepeated");
		if (unselectedRefs.has(row.reference)) return exception("originalMissing");
		if (candidates.some(({ digest }) => pending.has(digest)))
			return exception("copyPending");
		if (candidates.length > 1) return exception("multipleReceipts");
		if (!candidate) return exception("receiptMissing");
		if (month.ambiguousNames.has(candidate.name))
			return exception("filenameRepeated");
		if (candidate.entries.length !== 1 || entry?.cents == null)
			return exception("registerUnclear");
		if (entry.cents !== row.cents) return exception("amountDiffers");
		matched += 1;
		totalCents += row.cents;
		return [];
	});
	const receiptExceptions = active.flatMap((receipt) => {
		const [entry] = receipt.entries;
		const exception = (reason: string) => [{ receipt, reason }];
		if (!entry) return exception("notInRegister");
		if (month.ambiguousNames.has(receipt.name))
			return exception("filenameRepeated");
		if (receipt.entries.length !== 1) return exception("registerRepeated");
		if (!entry.reference || entry.cents === null)
			return exception("receiptInvalid");
		if (!bankByReference.has(entry.reference)) return exception("bankMissing");
		return [];
	});
	return { bankExceptions, receiptExceptions, totalCents, matched, excluded };
}
