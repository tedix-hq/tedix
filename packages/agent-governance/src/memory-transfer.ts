import { hashValue } from "./hash";
import type { Actor, MemoryAdapter, MemoryRevision } from "./types";

/** The bundle text with how many keys and revisions it holds. */
export async function exportMemoryBundle(
	memory: MemoryAdapter,
): Promise<{ bundle: string; keys: number; revisions: number }> {
	const lines: string[] = [];
	const entries = await memory.list();
	const batchSize = 4;
	for (let i = 0; i < entries.length; i += batchSize) {
		const histories = await Promise.all(
			entries.slice(i, i + batchSize).map(({ key }) => memory.history(key)),
		);
		for (const history of histories) {
			for (const revision of history) lines.push(JSON.stringify(revision));
		}
	}
	return {
		bundle: lines.length ? `${lines.join("\n")}\n` : "",
		keys: entries.length,
		revisions: lines.length,
	};
}

/** One JSON revision per line, with each key's history oldest first. */
export async function exportMemory(memory: MemoryAdapter): Promise<string> {
	return (await exportMemoryBundle(memory)).bundle;
}

async function validateBundle(bundle: string, allowRetainedHistory: boolean) {
	const revisions: MemoryRevision[] = [];
	for (const [index, line] of bundle.split("\n").entries()) {
		if (!line.trim()) continue;
		try {
			revisions.push(JSON.parse(line));
		} catch {
			throw new Error(`Invalid memory bundle line ${index + 1}`);
		}
	}
	const heads = new Map<string, number>();
	const retained = new Set<string>();
	const originals = new Map<string, MemoryRevision>();
	for (const row of revisions) {
		if (
			!row ||
			typeof row.key !== "string" ||
			!row.key.trim() ||
			typeof row.revisionId !== "string" ||
			!row.revisionId ||
			originals.has(row.revisionId) ||
			!Number.isSafeInteger(row.revision) ||
			row.revision < 1 ||
			((heads.has(row.key) || !allowRetainedHistory) &&
				row.revision !== (heads.get(row.key) ?? 0) + 1) ||
			!("value" in row) ||
			typeof row.writtenAt !== "string" ||
			typeof row.provenance?.actor?.id !== "string" ||
			typeof row.provenance.actor.kind !== "string" ||
			typeof row.provenance.source?.surface !== "string" ||
			![row.reviewedBy, row.reviewedAt, row.reviewNote].every(
				(value) => value === undefined || typeof value === "string",
			) ||
			(row.provenance.importedFrom !== undefined &&
				(!Array.isArray(row.provenance.importedFrom) ||
					!row.provenance.importedFrom.every(
						(origin) =>
							typeof origin?.store === "string" &&
							typeof origin.revisionId === "string",
					))) ||
			!["pending", "approved", "rejected"].includes(row.review)
		) {
			throw new Error("Invalid memory revision or history order");
		}
		if ((await hashValue(row.value)) !== row.hash) {
			throw new Error(
				`Memory hash mismatch for ${row.key} revision ${row.revision}`,
			);
		}
		if (!heads.has(row.key) && row.revision > 1) retained.add(row.key);
		heads.set(row.key, row.revision);
		originals.set(row.revisionId, row);
	}
	for (const row of revisions) {
		if (row.rolledBackFrom === undefined) continue;
		const target = originals.get(row.rolledBackFrom);
		if (
			typeof row.rolledBackFrom !== "string" ||
			(target
				? target.key !== row.key ||
					target.revision >= row.revision ||
					target.hash !== row.hash
				: !retained.has(row.key))
		)
			throw new Error(`Invalid memory rollback for ${row.key}`);
	}
	return { revisions, heads };
}

/** Prepare reviewed revisions so the destination can commit the whole bundle at once. */
export async function prepareReviewedMemoryImport(
	bundle: string,
	reviewer: Actor,
) {
	const { revisions } = await validateBundle(bundle, true);
	const store = `bundle:sha256:${await hashValue(bundle)}`;
	const reviewedAt = new Date().toISOString();
	const localIds = new Map(
		revisions.map((row) => [row.revisionId, crypto.randomUUID()]),
	);
	return revisions.map((row): MemoryRevision => ({
		key: row.key,
		revisionId: localIds.get(row.revisionId)!,
		revision: row.revision,
		hash: row.hash,
		value: row.value,
		writtenAt: row.writtenAt,
		review: row.review === "rejected" ? "rejected" : "approved",
		reviewedBy: reviewer.id,
		reviewedAt,
		provenance: {
			actor: reviewer,
			source: { surface: "memory_import" },
			importedFrom: [
				...(row.provenance.importedFrom ?? []),
				{ store, revisionId: row.revisionId },
			],
		},
		...(row.rolledBackFrom && localIds.has(row.rolledBackFrom)
			? { rolledBackFrom: localIds.get(row.rolledBackFrom) }
			: {}),
	}));
}

/**
 * Copy history into absent keys. The caller identifies the source store and
 * excludes concurrent destination writes. Validation precedes every write;
 * storage failures can still leave a partially imported bundle.
 */
export async function importMemory(
	memory: MemoryAdapter,
	bundle: string,
	store: string,
): Promise<number> {
	if (!store.trim()) throw new Error("Memory import needs a source store");
	const { revisions, heads } = await validateBundle(bundle, false);
	for (const key of heads.keys()) {
		if (await memory.read(key))
			throw new Error(`Memory key already exists: ${key}`);
	}
	const localIds = new Map<string, string>();
	for (const row of revisions) {
		const { revisionId, revision: _revision, hash: _hash, ...input } = row;
		const saved = await memory.write({
			...input,
			provenance: {
				...row.provenance,
				importedFrom: [
					...(row.provenance.importedFrom ?? []),
					{ store, revisionId },
				],
			},
			...(row.rolledBackFrom !== undefined
				? { rolledBackFrom: localIds.get(row.rolledBackFrom)! }
				: {}),
		});
		if (saved.hash !== row.hash || saved.revision !== row.revision) {
			throw new Error(`Memory adapter changed imported history for ${row.key}`);
		}
		localIds.set(revisionId, saved.revisionId);
	}
	return revisions.length;
}
