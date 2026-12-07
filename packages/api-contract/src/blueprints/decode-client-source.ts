import { Buffer } from "node:buffer";
import { brotliDecompressSync } from "node:zlib";

// Store generated editor clients compactly in the Worker while keeping the
// JavaScript installed into a workspace byte-for-byte identical.
export function decodeClientSource(sourceBrotliBase64: string): string {
	return brotliDecompressSync(
		Buffer.from(sourceBrotliBase64, "base64"),
	).toString("utf8");
}
