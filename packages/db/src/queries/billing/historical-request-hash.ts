/** Canonical digest binding historical exposure and decision requests. */
import { sha256Hex } from "@tedix/worker-kit/crypto";

export async function historicalRequestHash(input: unknown): Promise<string> {
	return sha256Hex(JSON.stringify(input));
}
