import { Gauge } from "@phosphor-icons/react";
import { hasWords } from "@tedix/api-contract/utils/search-words";
import { isLocalSession } from "@/lib/local-inference";
import { settingsPagePath } from "@/lib/os-settings-pages";

export const pacingAnchor = "subscription-pacing";

const pacing = {
	path: `${settingsPagePath("routing")}#${pacingAnchor}`,
	label: "Subscription pacing",
	context: "Routing › Preferences",
	aliases: "ChatGPT reserve weekly limits Codex pacing",
	icon: Gauge,
};

export function findPacingSetting(query: string) {
	if (!query.trim() || isLocalSession()) return;
	const text = `${pacing.label} ${pacing.context} ${pacing.aliases}`;
	return hasWords(text, query) ? pacing : undefined;
}
