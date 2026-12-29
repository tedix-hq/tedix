import { toast } from "@/components/kumo/toast";

/** Older words were saved, or belong to an earlier visit. */
const RECENT_MS = 20_000;
const SHOWN_CHARS = 160;

/** The latest notice, with the words of each file in it. */
let shown: { id: string; files: Map<string, string> } | undefined;

const kept = new Map<string, { words: string; at: number }>();

/** What was typed into an open file and is not saved yet, for this page only. */
export const keepUnsavedWords = (outputId: string, words: string) =>
	words ? kept.set(outputId, { words, at: Date.now() }) : kept.delete(outputId);

export const forgetUnsavedWords = (outputId: string) => kept.delete(outputId);

/**
 * A file, or every open one, went out of reach. Words that could not be saved
 * any more are shown to the person who typed them, to copy.
 */
export function showUnsavedWords(outputId?: string): void {
	const ids = outputId ? [outputId] : [...kept.keys()];
	const found = ids.flatMap((id): [string, string][] => {
		const entry = kept.get(id);
		return entry && Date.now() - entry.at < RECENT_MS
			? [[id, entry.words]]
			: [];
	});
	for (const id of ids) kept.delete(id);
	if (!found.length) return;
	// More was typed while the file was closing: one notice, with all of it.
	const again = shown && found.some(([id]) => shown!.files.has(id));
	if (again) toast.dismiss(shown!.id);
	const files = new Map([...(again ? shown!.files : []), ...found]);
	const words = [...files.values()].join("\n");
	const id = toast.message("Your last words may not be saved", {
		duration: 60_000,
		description:
			words.length > SHOWN_CHARS ? `${words.slice(0, SHOWN_CHARS)}…` : words,
		actions: [
			{
				children: "Copy",
				onClick: () =>
					void navigator.clipboard.writeText(words).then(
						() => {
							toast.dismiss(id);
							toast.message("Copied");
						},
						() => toast.error("Could not copy. Select the text instead."),
					),
			},
		],
	});
	shown = { id, files };
}
