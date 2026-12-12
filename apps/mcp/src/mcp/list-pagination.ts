function encodeCursor(value: string): string {
	let binary = "";
	for (const byte of new TextEncoder().encode(value)) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary);
}

function decodeAnchor(cursor: unknown, prefix: string): string | undefined {
	if (typeof cursor !== "string") return;
	try {
		const bytes = Uint8Array.from(atob(cursor), (char) => char.charCodeAt(0));
		const value = new TextDecoder("utf-8", {
			fatal: true,
			ignoreBOM: false,
		}).decode(bytes);
		if (value.startsWith(prefix)) return value.slice(prefix.length);
	} catch {
		// Malformed base64 or UTF-8 is an invalid cursor.
	}
}

/** Callers sort by key after filtering. A null page means Invalid params (-32602). */
export function paginateSortedList<T>(
	entries: T[],
	cursor: unknown,
	prefix: "tools-after:" | "skills-after:",
	pageSize: number,
	key: (entry: T) => string,
): { items: T[]; nextCursor?: string } | null {
	let start = 0;
	if (cursor !== undefined) {
		const anchor = decodeAnchor(cursor, prefix);
		if (!anchor) return null;
		// The anchor itself may have disappeared between requests.
		start = entries.findIndex((entry) => key(entry) > anchor);
		if (start === -1) return { items: [] };
	} else if (entries.length <= pageSize) {
		return { items: entries };
	}

	const end = start + pageSize;
	const items = entries.slice(start, end);
	if (end >= entries.length) return { items };
	return { items, nextCursor: encodeCursor(prefix + key(entries[end - 1]!)) };
}
