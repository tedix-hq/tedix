import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { TediMemoryDocumentRow } from "../../schema/tedi-memory";
import type { TediMemoryQuery } from "../tedi-memory-store";
import { readAllTediMemoryRows } from "./copy-side";
import type {
	TediMemoryCopySide,
	TediMemoryOwnerPort,
	TediMemoryParityReport,
} from "./types";

const PROBE_TEDI = "tedi-memory-parity-probe";

async function rowHashes(rows: TediMemoryDocumentRow[]) {
	const hashes = new Map<string, string>();
	for (const row of rows)
		hashes.set(row.id, await sha256Hex(stableStringify(row)));
	const digest = await sha256Hex(
		[...hashes].map(([id, hash]) => `${id}:${hash}`).join("\n"),
	);
	return { hashes, digest };
}

/** Compare every row and the gateway's read results for each tedi, in order. */
export async function compareTediMemoryStores(input: {
	organizationId: string;
	direction: "import" | "restore";
	source: TediMemoryCopySide;
	target: TediMemoryCopySide;
	owner: TediMemoryOwnerPort;
	skippedTedis?: readonly string[];
}): Promise<TediMemoryParityReport> {
	const skipped = new Set(input.skippedTedis ?? []);
	const sourceRows = (await readAllTediMemoryRows(input.source)).filter(
		(row) => !skipped.has(row.tediId),
	);
	const targetRows = await readAllTediMemoryRows(input.target);
	const source = await rowHashes(sourceRows);
	const target = await rowHashes(targetRows);
	const missing = [...source.hashes.keys()].filter(
		(id) => !target.hashes.has(id),
	);
	const unexpected = [...target.hashes.keys()].filter(
		(id) => !source.hashes.has(id),
	);
	const changed = [...source.hashes].filter(
		([id, hash]) => target.hashes.has(id) && target.hashes.get(id) !== hash,
	);

	const mismatched: TediMemoryParityReport["queries"]["mismatched"] = [];
	let compared = 0;
	const same = async (
		tediId: string,
		query: TediMemoryQuery,
		name?: string,
	) => {
		compared++;
		const [a, b] = await Promise.all([
			input.source.read(tediId, query),
			input.target.read(tediId, query),
		]);
		if (stableStringify(a) !== stableStringify(b))
			mismatched.push({ tediId, operation: query.operation, name });
	};
	const tediIds = [...new Set(sourceRows.map((row) => row.tediId))].sort();
	for (const tediId of tediIds) {
		await same(tediId, { operation: "documents", input: {} });
		await same(tediId, { operation: "notes", input: {} });
		const documents = new Map(
			sourceRows
				.filter((row) => row.tediId === tediId)
				.map((row) => [`${row.kind}\u0000${row.name}`, row]),
		);
		for (const { kind, name } of documents.values()) {
			const document = { kind, name };
			await same(tediId, { operation: "current", input: document }, name);
			await same(tediId, { operation: "history", input: document }, name);
			await same(
				tediId,
				{ operation: "versions", input: { ...document, limit: 20 } },
				name,
			);
		}
	}

	// Another tedi sees none of these documents or revisions in the target store.
	let otherTedi =
		(
			(await input.target.read(PROBE_TEDI, {
				operation: "documents",
				input: {},
			})) as unknown[]
		).length === 0;
	for (const row of targetRows.slice(0, 20)) {
		const other = tediIds.find((id) => id !== row.tediId) ?? PROBE_TEDI;
		if (
			(await input.target.read(other, {
				operation: "revision",
				input: { revisionId: row.id },
			})) !== null
		)
			otherTedi = false;
	}
	const otherOrganization = await input.owner.refusesOtherOrganization();

	const body = {
		organizationId: input.organizationId,
		direction: input.direction,
		source: { rows: sourceRows.length, digest: source.digest },
		target: { rows: targetRows.length, digest: target.digest },
		missing: missing.slice(0, 50),
		unexpected: unexpected.slice(0, 50),
		changed: changed.slice(0, 50).map(([id]) => id),
		skippedTedis: [...skipped].sort(),
		queries: { compared, mismatched },
		denial: { otherTedi, otherOrganization },
		ok:
			source.digest === target.digest &&
			sourceRows.length === targetRows.length &&
			mismatched.length === 0 &&
			otherTedi &&
			otherOrganization,
	};
	return { ...body, digest: await sha256Hex(stableStringify(body)) };
}
