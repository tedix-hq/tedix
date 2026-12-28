import { MemoryConsolidationSchema } from "@tedix/api-contract/schemas/memory-observations";
import { oneLine } from "@tedix/worker-kit/text";
import type { MemoryFact } from "../../schema/memory-facts";

export function readConsolidation(fact: { metadata: MemoryFact["metadata"] }) {
	const result = MemoryConsolidationSchema.safeParse(
		fact.metadata?.consolidation,
	);
	return result.success ? result.data : null;
}

export async function consolidationDigest(value: unknown): Promise<string> {
	const hash = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(JSON.stringify(value)),
	);
	return Array.from(new Uint8Array(hash), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

/** Exact-source refreshes are extractive: removing evidence cannot preserve its old claim. */
export function consolidationStatement(
	sources: MemoryFact[],
	disputed: boolean,
): string {
	const texts = [...new Set(sources.map((source) => oneLine(source.content)))];
	return `${disputed ? "Conflicting evidence: " : ""}${texts.join(" ")}`;
}
