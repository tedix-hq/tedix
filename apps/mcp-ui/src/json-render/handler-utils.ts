/**
 * Shared action handler utilities for json-render renderers.
 *
 * Extracted from TedixRenderer and PreviewRenderer to avoid duplication.
 */

import type { StateStore } from "@json-render/core";
import { openSafeExternalUrl, safeLinkHref } from "@tedix/widget-ui/safe-url";
import { appendUtmParams, type UtmParams } from "../lib/utm";
import { tedixHandlers } from "./registry";

/**
 * Build the base tedix action handlers wired to the given StateStore.
 * The returned handlers close over the store so setState/getState always
 * read the current snapshot via a single batched `store.update()` call.
 */
export function buildTedixActionHandlers(
	stateStore: StateStore,
): Record<string, (params: Record<string, unknown>) => Promise<void>> {
	const handlers = tedixHandlers(
		() => (updater) => {
			const prev = stateStore.getSnapshot();
			const next = updater(prev);
			const updates: Record<string, unknown> = {};
			for (const key of Object.keys(next)) {
				updates[`/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`] =
					next[key];
			}
			stateStore.update(updates);
		},
		() => stateStore.getSnapshot(),
	);
	return {
		...handlers,
		// Published layouts still use this name. TedixRenderer overrides it
		// with the host bridge; standalone previews keep the safe local opener.
		open_url: async ({ url }) => {
			const href = safeLinkHref(url);
			const utmParams = stateStore.getSnapshot()._utmParams as
				| UtmParams
				| undefined;
			openSafeExternalUrl(
				href === undefined ? url : appendUtmParams(href, utmParams),
			);
		},
	};
}
