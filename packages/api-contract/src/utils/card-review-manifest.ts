import { APP_RUNTIME_ENTRY } from "../schemas/os-app-runtime";
import {
	CARD_REVIEW_ENTRY,
	type CardReviewConfig,
	CardReviewConfigSchema,
	type CardReviewSource,
} from "../schemas/os-card-review";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import {
	DECISION_DECK_ENTRY,
	DecisionDeckConfigSchema,
} from "../schemas/os-decision-deck";

export type CardReviewConfigResult =
	| { kind: "none" }
	| { kind: "invalid"; message: string }
	| { kind: "ok"; config: CardReviewConfig };

/** Whether a manifest selects this built-in app, and with which settings. */
export function cardReviewConfigFromManifest(
	manifest: OsGadgetManifest | null | undefined,
): CardReviewConfigResult {
	if (manifest?.entry.trim() !== CARD_REVIEW_ENTRY) return { kind: "none" };
	const parsed = CardReviewConfigSchema.safeParse(manifest.config);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		return {
			kind: "invalid",
			message: issue
				? `${issue.path.join(".") || "config"}: ${issue.message}`
				: "The app settings are not valid",
		};
	}
	return { kind: "ok", config: parsed.data };
}

/**
 * The factory card sources an app manifest names: a Card review app's
 * `sources` or a Decision Deck app's `factorySources`; null for other apps
 * or invalid settings.
 */
export function factorySourcesFromManifest(manifest: unknown): {
	path: "sources" | "factorySources";
	sources: CardReviewSource[];
} | null {
	if (!manifest || typeof manifest !== "object") return null;
	const { entry, config } = manifest as {
		entry?: unknown;
		config?: { settings?: { workView?: unknown; workConfig?: unknown } };
	};
	if (entry === APP_RUNTIME_ENTRY && config?.settings?.workView === "deck") {
		const parsed = DecisionDeckConfigSchema.safeParse(
			config.settings.workConfig,
		);
		return parsed.success
			? { path: "factorySources", sources: parsed.data.factorySources }
			: null;
	}
	if (entry === CARD_REVIEW_ENTRY) {
		const parsed = CardReviewConfigSchema.safeParse(config);
		return parsed.success
			? { path: "sources", sources: parsed.data.sources }
			: null;
	}
	if (entry === DECISION_DECK_ENTRY) {
		const parsed = DecisionDeckConfigSchema.safeParse(config);
		return parsed.success
			? { path: "factorySources", sources: parsed.data.factorySources }
			: null;
	}
	return null;
}
