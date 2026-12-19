/** Parsed tool-call ref: `{runId}:step:{stepNumber}:{index}:{toolName}`. */
export interface ParsedToolCallRef {
	runId: string;
	stepNumber: number;
	index: number;
	toolName: string;
}

/** The subset of a linked rationale episode the miner reads. */
export interface LinkedEpisodeRecord {
	runId: string | null;
	toolCallRefs: string[] | null;
}

/** One run's ordered tool-name sequence, rebuilt from its refs. */
export interface RunToolSequence {
	runId: string;
	tools: string[];
}

/**
 * Parse one WS1 tool-call ref (do.ts `toolCallRefsForRun`):
 * `{runId}:step:{stepNumber}:{index}:{toolName}`. `runId` may itself contain
 * colons (fireKeys do), so the parser anchors on the LAST `:step:` marker
 * rather than splitting the whole string.
 */
export function parseToolCallRef(ref: string): ParsedToolCallRef | null {
	const marker = ":step:";
	const at = ref.lastIndexOf(marker);
	if (at <= 0) return null;
	const runId = ref.slice(0, at);
	const rest = ref.slice(at + marker.length).split(":");
	if (rest.length < 3) return null;
	const stepNumber = Number(rest[0]);
	if (!Number.isInteger(stepNumber) || stepNumber < 0) return null;
	const index = Number(rest[1]);
	if (!Number.isInteger(index) || index < 0) return null;
	const toolName = rest.slice(2).join(":").trim();
	if (!toolName) return null;
	return { runId, stepNumber, index, toolName };
}

/**
 * Rebuild per-run ordered tool-name sequences from linked episode records.
 * Multiple rationale records for the same run merge (refs dedupe by identity);
 * ordering is (stepNumber, index). The ref's own embedded runId is
 * authoritative; unparsable refs are skipped.
 */
export function extractRunToolSequences(
	records: readonly LinkedEpisodeRecord[],
): RunToolSequence[] {
	const byRun = new Map<string, Map<string, ParsedToolCallRef>>();
	for (const record of records) {
		for (const ref of record.toolCallRefs ?? []) {
			const parsed = parseToolCallRef(ref);
			if (!parsed) continue;
			let refs = byRun.get(parsed.runId);
			if (!refs) {
				refs = new Map();
				byRun.set(parsed.runId, refs);
			}
			refs.set(ref, parsed);
		}
	}
	const sequences: RunToolSequence[] = [];
	for (const [runId, refs] of byRun) {
		const ordered = [...refs.values()].sort(
			(a, b) => a.stepNumber - b.stepNumber || a.index - b.index,
		);
		if (ordered.length === 0) continue;
		sequences.push({ runId, tools: ordered.map((r) => r.toolName) });
	}
	return sequences.sort((a, b) => a.runId.localeCompare(b.runId));
}
