/** String payload sizes only: no JSON copy of a large prompt or tool result. */
export function payloadSize(value: unknown): { chars: number; bytes: number } {
	let chars = 0;
	let bytes = 0;
	const seen = new WeakSet<object>();
	const visit = (part: unknown): void => {
		if (typeof part === "string") {
			chars += part.length;
			// UTF-8 length by code unit; a string iterator per character cost
			// ~10 ms per model round on a full prompt.
			for (let index = 0; index < part.length; index++) {
				const code = part.charCodeAt(index);
				if (code < 0x80) bytes += 1;
				else if (code < 0x800) bytes += 2;
				else if (
					code >= 0xd800 &&
					code < 0xdc00 &&
					index + 1 < part.length &&
					(part.charCodeAt(index + 1) & 0xfc00) === 0xdc00
				) {
					bytes += 4;
					index++;
				} else bytes += 3;
			}
		} else if (part instanceof ArrayBuffer || ArrayBuffer.isView(part)) {
			bytes += part.byteLength;
		} else if (part && typeof part === "object" && !seen.has(part)) {
			seen.add(part);
			for (const nested of Object.values(part)) visit(nested);
		}
	};
	visit(value);
	return { chars, bytes };
}

/** Peak bytes held while parallel tool results are projected into native Pi. */
export class TurnHeapProxy {
	promptChars = 0;
	private inFlightToolResultBytes = 0;
	private peakInFlightToolResultBytes = 0;

	holdToolResult(result: unknown): () => void {
		const { bytes } = payloadSize(result);
		this.inFlightToolResultBytes += bytes;
		this.peakInFlightToolResultBytes = Math.max(
			this.peakInFlightToolResultBytes,
			this.inFlightToolResultBytes,
		);
		return () => {
			this.inFlightToolResultBytes -= bytes;
		};
	}

	snapshot() {
		return {
			promptChars: this.promptChars,
			inFlightToolResultBytes: this.inFlightToolResultBytes,
			peakInFlightToolResultBytes: this.peakInFlightToolResultBytes,
		};
	}
}
