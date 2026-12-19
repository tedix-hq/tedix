import {
	AGGREGATE_SURFACE_CACHE_TTL_MS,
	type AggregateSurfaceCacheEntry,
} from "./aggregate-surface-cache";
import type { AggregatedMcpSurface } from "./aggregate-types";
import { createAggregateCacheKeyHash } from "./lib/cache-key-hash";

/**
 * One aggregate snapshot, shared by the L2 and R2 writes.
 *
 * Root surfaces serialize to ~25 MB. Holding that text, its encoded bytes and
 * a gzip input copy beside the graph being served crossed the 128 MB isolate
 * limit during stale revalidations (tedix-unified `exceededMemory`, 12 Dec
 * 2026). The text is never built: `generation` hashes the JSON piece by piece
 * and `body` streams the same JSON again for each write. `generation` equals
 * `hashAggregateCacheKey(JSON.stringify(surface))`, so a reader can recognize
 * a snapshot it already holds in memory without parsing it again.
 */
export type SerializedAggregateSnapshot = {
	/** A new UTF-8 stream of the snapshot JSON on every call. */
	body: () => ReadableStream<Uint8Array>;
	/** JSON length in UTF-16 code units. */
	length: number;
	generation: string;
	cachedAt: number;
};

/** The pieces of `JSON.stringify(surface)`, one array element at a time. */
function* aggregateSnapshotPieces(
	surface: AggregatedMcpSurface,
): Generator<string> {
	let separator = "{";
	for (const [key, value] of Object.entries(surface)) {
		if (Array.isArray(value)) {
			yield `${separator}${JSON.stringify(key)}:[`;
			for (let index = 0; index < value.length; index++) {
				yield (index ? "," : "") + (JSON.stringify(value[index]) ?? "null");
			}
			yield "]";
		} else {
			const text = JSON.stringify(value);
			if (text === undefined) continue;
			yield `${separator}${JSON.stringify(key)}:${text}`;
		}
		separator = ",";
	}
	yield separator === "{" ? "{}" : "}";
}

const SNAPSHOT_STREAM_CHUNK_CHARS = 64 * 1024;

export function aggregateSnapshotStream(
	surface: AggregatedMcpSurface,
): ReadableStream<Uint8Array> {
	return streamJsonPieces(aggregateSnapshotPieces(surface));
}

export function streamJsonPieces(
	pieces: Generator<string>,
): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			let text = "";
			while (text.length < SNAPSHOT_STREAM_CHUNK_CHARS) {
				const next = pieces.next();
				if (next.done) {
					if (text) controller.enqueue(encoder.encode(text));
					controller.close();
					return;
				}
				text += next.value;
			}
			controller.enqueue(encoder.encode(text));
		},
		cancel() {
			pieces.return(undefined);
		},
	});
}

export function serializeAggregateSnapshot(
	result: AggregatedMcpSurface,
	cachedAt = Date.now(),
): SerializedAggregateSnapshot {
	const hash = createAggregateCacheKeyHash();
	let length = 0;
	for (const piece of aggregateSnapshotPieces(result)) {
		hash.update(piece);
		length += piece.length;
	}
	return {
		body: () => aggregateSnapshotStream(result),
		length,
		generation: hash.digest(),
		cachedAt,
	};
}

export type AggregateTierRead = {
	surface: AggregatedMcpSurface;
	stale: boolean;
	generation?: string;
	/** When the snapshot was built. */
	cachedAt: number;
	/** True when the in-memory `reuse` object was returned without parsing. */
	reused: boolean;
};
export type AggregateTierReadOptions = {
	allowExpired?: boolean;
	/**
	 * The isolate's last copy for this key, possibly expired. A tier holding the
	 * same generation returns this object and never reads its body: parsing a
	 * root snapshot allocates ~25 MB of text plus its object graph, and a new
	 * object also discards every revision-owned catalog projection.
	 */
	reuse?: AggregateSurfaceCacheEntry;
	promoteToL2?: boolean;
	ctx?: Pick<ExecutionContext, "waitUntil">;
};

export type AggregateSnapshotEncoding = "gzip" | undefined;

// Releasing an unread body is best effort and never awaited: cancelling one
// branch of a teed stream settles only once every branch is cancelled.
export function cancelSnapshotBody(cancel: () => unknown): void {
	void Promise.resolve()
		.then(cancel)
		.catch(() => {});
}

type SnapshotBodySource = {
	cachedAt: string | null | undefined;
	generation: string | null | undefined;
	json: () => Promise<unknown>;
	cancel: () => unknown;
};

type SnapshotBodyRead = {
	surface: AggregatedMcpSurface | undefined;
	cachedAt: number;
	generation?: string;
	reused: boolean;
};

/**
 * Decode one tier's snapshot. Current snapshots carry their age and generation
 * as metadata, so a reader can decide to skip the body before reading it.
 */
export async function readSnapshotBody(
	source: SnapshotBodySource,
	reuse: AggregateSurfaceCacheEntry | undefined,
	isAbandoned: () => boolean,
	release?: () => void,
): Promise<SnapshotBodyRead | null> {
	if (isAbandoned()) {
		cancelSnapshotBody(source.cancel);
		return null;
	}
	const cachedAt = Number(source.cachedAt);
	if (source.generation && Number.isFinite(cachedAt)) {
		if (reuse?.generation === source.generation) {
			cancelSnapshotBody(source.cancel);
			return {
				surface: reuse.result,
				cachedAt,
				generation: source.generation,
				reused: true,
			};
		}
		// The isolate's expired copy is being replaced; let it go before the
		// replacement is parsed instead of holding both graphs.
		release?.();
		return {
			surface: (await source.json()) as AggregatedMcpSurface,
			cachedAt,
			generation: source.generation,
			reused: false,
		};
	}
	cancelSnapshotBody(source.cancel);
	return null;
}

export function toTierRead(
	read: SnapshotBodyRead | null,
	hardTtlMs: number,
	allowExpired = false,
): AggregateTierRead | null {
	const surface = read?.surface;
	// Never serve a degraded/foreign snapshot — degraded surfaces are not
	// written, but guard defensively against an older/foreign entry.
	if (!read || !surface || surface.degraded) return null;
	const age = Date.now() - read.cachedAt;
	if (age >= hardTtlMs && !allowExpired) return null; // too stale → rebuild
	return {
		surface,
		stale: age >= AGGREGATE_SURFACE_CACHE_TTL_MS,
		cachedAt: read.cachedAt,
		...(read.generation ? { generation: read.generation } : {}),
		reused: read.reused,
	};
}
