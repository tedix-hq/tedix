import { MemoryConsolidationSchema } from "@tedix/api-contract/schemas/memory-observations";
import { oneLine } from "@tedix/worker-kit/text";
import type { MemoryFact } from "../../schema/memory-facts";
import { sha256Hex } from "@tedix/worker-kit/crypto";

export function readConsolidation(fact: { metadata: MemoryFact["metadata"] }) {
	const result = MemoryConsolidationSchema.safeParse(
		fact.metadata?.consolidation,
	);
	return result.success ? result.data : null;
}

export async function consolidationDigest(value: unknown): Promise<string> {
	return await sha256Hex(new TextEncoder().encode(JSON.stringify(value)));
}

/** Exact-source refreshes are extractive: removing evidence cannot preserve its old claim. */
export function consolidationStatement(
	sources: MemoryFact[],
	disputed: boolean,
): string {
	const texts = [...new Set(sources.map((source) => oneLine(source.content)))];
	return `${disputed ? "Conflicting evidence: " : ""}${texts.join(" ")}`;
}
