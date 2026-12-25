import type { TurnMemory } from "@tedix/api-contract/schemas/turn-memory";
import { memorySourceReferences } from "@tedix/context-core/memory-freshness";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";

const UNAVAILABLE =
	"# Current task state unavailable\n\nLive refresh failed. Remembered preferences remain applicable, but task status, approvals and deadlines in memory are unverified. Do not act on or chase remembered tasks until their canonical source can be read. Missing state is not proof of completion or absence.";

/** Later snapshots win; preferences and tasks stay deduplicated by id. */
export function mergeTurnMemory(states: TurnMemory[]): TurnMemory {
	const [first, ...rest] = states;
	if (!first) throw new Error("No turn memory to merge");
	const state = { ...first };
	for (const next of rest) {
		state.checkedAt = next.checkedAt;
		state.preferences = [
			...new Map(
				[...state.preferences, ...next.preferences].map((preference) => [
					preference.id,
					preference,
				]),
			).values(),
		];
		state.tasks = [
			...new Map(
				[...state.tasks, ...next.tasks].map((task) => [task.id, task]),
			).values(),
		];
		state.unresolvedReferences = [
			...new Set([...state.unresolvedReferences, ...next.unresolvedReferences]),
		].filter((id) => !state.tasks.some((task) => task.id === id));
		state.truncated ||= next.truncated;
	}
	return state;
}

// TurnMemoryInputSchema's per-request limit.
const BATCH_SIZE = 100;

/** Reads every reference; batches are independent, so they run together. */
export async function readTurnMemory(
	references: string[],
	refresh: (references: string[]) => Promise<TurnMemory>,
): Promise<TurnMemory> {
	const batches = [references.slice(0, BATCH_SIZE)];
	for (
		let offset = BATCH_SIZE;
		offset < references.length;
		offset += BATCH_SIZE
	)
		batches.push(references.slice(offset, offset + BATCH_SIZE));
	return mergeTurnMemory(await Promise.all(batches.map(refresh)));
}

// Keep the full snapshot for reuse. Only rank the copy sent to the model.
// A task named in the current request always survives the background budget.
function chatSnapshot(state: TurnMemory, userText: string): TurnMemory {
	const named = new Set(memorySourceReferences(userText));
	const terms = new Set(userText.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu));
	function select<T>(
		rows: T[],
		describe: (row: T) => string,
		budget: number,
	): T[] {
		if (JSON.stringify(rows).length <= budget) return rows;
		const ranked = rows
			.map((row) => {
				const words = new Set(
					describe(row)
						.toLowerCase()
						.match(/[\p{L}\p{N}]{4,}/gu),
				);
				let score = 0;
				for (const word of words) if (terms.has(word)) score++;
				return { row, score };
			})
			.sort((a, b) => b.score - a.score);
		const selected = new Set<T>();
		for (const { row } of ranked) {
			const size = JSON.stringify(row).length + 1;
			if (size > budget) continue;
			selected.add(row);
			budget -= size;
		}
		return rows.filter((row) => selected.has(row));
	}
	const preferences = select(state.preferences, (p) => p.content, 6000);
	const tasks = [
		...state.tasks.filter((t) => named.has(t.id)),
		...select(
			state.tasks.filter((t) => !named.has(t.id)),
			(t) => t.title,
			3000,
		),
	];
	return {
		...state,
		preferences,
		tasks,
		truncated:
			state.truncated ||
			tasks.length < state.tasks.length ||
			preferences.length < state.preferences.length,
	};
}

export function renderTurnMemory(
	state: TurnMemory | null,
	userText?: string,
): string {
	if (!state) return UNAVAILABLE;
	if (userText !== undefined) state = chatSnapshot(state, userText);
	return [
		"# Preferences and current task state",
		"Remembered task state is historical. Use the live state below before acting. Completed or cancelled Work stays closed. An elapsed deadline does not authorize action. A snapshot is not approval or an admitted Attempt; verify authorization at execution. For references not resolved here, read their canonical source before acting or chasing anyone.",
		...(state.truncated
			? [
					"This snapshot is partial. Search memory for missing preferences and read live Work for task lists or missing details.",
				]
			: []),
		wrapUntrustedInput(JSON.stringify(state), "turn_memory"),
	].join("\n\n");
}

/** Canonical refresh is awaited independently of the optional semantic recall budget. */
export async function refreshTurnMemory(input: {
	userText: string;
	remembered: string;
	history?: "fresh" | readonly { content: string }[];
	refresh: (references: string[]) => Promise<TurnMemory>;
}): Promise<string> {
	// A source wake gets one live snapshot, prioritizing the current request.
	const fresh = input.history === "fresh";
	const sources = [input.userText, input.remembered];
	if (input.history && input.history !== "fresh") {
		for (const turn of input.history) sources.push(turn.content);
	}
	const references = memorySourceReferences(
		sources,
		fresh ? BATCH_SIZE + 1 : Infinity,
	);
	const truncated = fresh && references.length > BATCH_SIZE;
	const state = await readTurnMemory(
		truncated ? references.slice(0, BATCH_SIZE) : references,
		input.refresh,
	).catch(() => null);
	return renderTurnMemory(
		state && truncated ? { ...state, truncated: true } : state,
		input.history && !fresh ? input.userText : undefined,
	);
}
