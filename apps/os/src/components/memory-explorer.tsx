import { CoreMemory } from "@/components/core-memory";
import { MemoryDecisions } from "@/components/memory-decisions";
import { MemoryKnowledgeMap } from "@/components/memory-knowledge-map";
import { useOsFormattingPreferences } from "@/lib/format";

export function MemoryExplorer({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();

	return (
		<>
			<CoreMemory tediId={tediId} />
			<MemoryKnowledgeMap tediId={tediId} />
			<MemoryDecisions tediId={tediId} />
		</>
	);
}
