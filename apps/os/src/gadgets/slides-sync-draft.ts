import type { OsPresentationDeck } from "@tedix/api-contract/schemas/os-output-presentation";
import { projectDeck } from "@tedix/api-contract/utils/os-output-content";
import type { PresentationContent } from "@tedix/api-contract/schemas/os-output-content";
import type { SlidesContext } from "./slides-context";

import { draftPace } from "./draft-pace";
import { unsavedWords } from "./unsaved-words";

type DraftTarget = { slot: string; outputId: string };
type RetainedDraft = { revision: number; content: PresentationContent };

/** While typing, the recovery draft is written at most this often. */
const DRAFT_TYPING_MS = 500;

export function createSlidesRecoveryDraft(
	{ bridge }: Pick<SlidesContext, "bridge">,
	{
		target,
		snapshot,
		onWriteFailure,
	}: {
		target: () => DraftTarget;
		snapshot: () =>
			| {
					deck: OsPresentationDeck;
					revision: number;
					saved: PresentationContent;
			  }
			| undefined;
		onWriteFailure: () => void;
	},
) {
	let writes: Promise<void> = Promise.resolve();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let writtenAt = 0;
	const pace = draftPace(DRAFT_TYPING_MS);

	function write() {
		clearTimeout(timer);
		timer = undefined;
		const draft = snapshot();
		if (!draft) return Promise.resolve();
		writtenAt = Date.now();
		// Post right away: an iframe can disappear before a timer or cleanup runs.
		const receipt = pace
			.time(() =>
				bridge.call("app.draft.write", {
					...target(),
					revision: draft.revision,
					content: projectDeck(draft.deck),
					words: unsavedWords(draft.saved.deck, draft.deck),
				}),
			)
			.then(() => undefined, onWriteFailure);
		// The host applies messages in order; clearing waits for every receipt.
		writes = Promise.all([writes, receipt]).then(() => undefined);
		return receipt;
	}

	return {
		async read() {
			const draft = await bridge.call<RetainedDraft | null>(
				"app.draft.read",
				target(),
			);
			if (
				draft &&
				(draft.content?.kind !== "presentation" ||
					!Number.isInteger(draft.revision) ||
					draft.revision < 1)
			)
				throw new Error("The unsaved changes kept on this device are damaged");
			return draft;
		},
		write,
		changed(typing: boolean) {
			if (!typing || Date.now() - writtenAt >= pace.wait) void write();
			else
				timer ??= setTimeout(
					() => void write(),
					pace.wait - (Date.now() - writtenAt),
				);
		},
		flush() {
			if (timer) void write();
		},
		async clear(shouldClear: () => boolean, lost = false) {
			await writes;
			// An edit made while waiting has already posted a newer draft; keep it.
			if (shouldClear())
				await bridge.call("app.draft.clear", { ...target(), lost });
		},
		disconnect() {
			clearTimeout(timer);
		},
	};
}
