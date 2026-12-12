/**
 * Short, stable, fixed-length key derived from a raw cache fingerprint.
 *
 * Raw aggregate fingerprints are the full entries JSON, which for large
 * aggregates (tedix-unified, 31 apps) runs to several KB — past R2's 1024-byte
 * object-key limit, so the L3 write threw silently and the expensive surfaces
 * never cached. The hash also keeps Cache API URLs bounded. cyrb53 (53-bit)
 * → ~14 hex chars; collision risk is negligible across the handful of distinct
 * fingerprints. Not a security hash — just a compact cache key.
 */
export function hashAggregateCacheKey(cacheKey: string): string {
	const hash = createAggregateCacheKeyHash();
	hash.update(cacheKey);
	return hash.digest();
}

/**
 * Incremental form of {@link hashAggregateCacheKey}: updating with consecutive
 * pieces gives the same digest as hashing their concatenation, so a large
 * snapshot can be hashed without building its text.
 */
export function createAggregateCacheKeyHash() {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	return {
		update(text: string) {
			for (let i = 0; i < text.length; i++) {
				const ch = text.charCodeAt(i);
				h1 = Math.imul(h1 ^ ch, 2654435761);
				h2 = Math.imul(h2 ^ ch, 1597334677);
			}
		},
		digest(): string {
			let f1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
			f1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
			let f2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
			f2 ^= Math.imul(f1 ^ (f1 >>> 13), 3266489909);
			return (4294967296 * (2097151 & f2) + (f1 >>> 0))
				.toString(16)
				.padStart(14, "0");
		},
	};
}
