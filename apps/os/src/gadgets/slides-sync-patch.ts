import type { OsPresentationDeck } from "@tedix/api-contract/schemas/os-output-presentation";
import { projectDeck } from "@tedix/api-contract/utils/os-output-content";
import type { PresentationContent } from "@tedix/api-contract/schemas/os-output-content";
import {
	mergeOutputContent,
	type OutputMergePreference,
} from "@tedix/api-contract/utils/output-merge";
import { createOutputSync } from "../lib/output-sync";
import type { SlidesContext } from "./slides-context";
import { isSlidesAccessDenied } from "./slides-errors";

export type SavedPresentation = {
	output: { id: string; title: string; workspaceId: string };
	revision: { revision: number; content: PresentationContent };
};

export const slidesProjections = {
	presentationSlides: (deck: OsPresentationDeck) => projectDeck(deck).slides,
};

export function deckOf(content: PresentationContent) {
	return structuredClone(content.deck);
}

export function mergeSlidesContent(
	base: PresentationContent,
	deck: OsPresentationDeck,
	latest: PresentationContent,
	prefer?: OutputMergePreference,
) {
	return mergeOutputContent(base, projectDeck(deck), latest, {
		...slidesProjections,
		prefer,
	});
}

/** Keep the saved copy in sync using revision patches and full reads as needed. */
export function createSlidesRevisionSync({
	bridge,
	slot,
	context,
}: Pick<SlidesContext, "bridge" | "slot" | "context">) {
	const sync = createOutputSync<PresentationContent, SavedPresentation>(
		bridge,
		slot,
		slidesProjections,
	);
	// The host reads the bound Output directly; the app server is the fallback
	// for hosts that cannot (share links, older hosts).
	const read = () =>
		bridge.call<SavedPresentation>("outputs.readRevision", { slot }).catch(() =>
			bridge.call<SavedPresentation>("app.call", {
				method: "readPresentation",
				args: [{}],
			}),
		);
	function parse(value: SavedPresentation) {
		if (
			value?.output?.workspaceId !== context.workspaceId ||
			value.revision?.content?.kind !== "presentation" ||
			!Number.isInteger(value.revision.revision) ||
			value.revision.revision < 1
		)
			throw new Error("Presentation response does not match this workspace");
		return value;
	}

	/** The saved copy the unsaved canvas was edited from, if it still exists. */
	async function baseContent(loaded: SavedPresentation, basis: number) {
		if (basis === loaded.revision.revision) return loaded.revision.content;
		try {
			const older = await bridge.call<SavedPresentation>(
				"outputs.readRevision",
				{
					slot,
					revision: basis,
				},
			);
			return older?.revision?.revision === basis &&
				older.revision.content?.kind === "presentation"
				? older.revision.content
				: undefined;
		} catch (error) {
			if (isSlidesAccessDenied(error)) throw error;
			return undefined;
		}
	}

	return {
		async load() {
			return sync.remember(parse(await read()));
		},
		async latest() {
			return parse(await sync.latest(read));
		},
		async save(deck: OsPresentationDeck, basis: number, asked: boolean) {
			return parse(await sync.save(projectDeck(deck), basis, read, asked));
		},
		baseContent,
	};
}
