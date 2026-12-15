import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { isRecord } from "@tedix/api-contract/utils/is-record";

/** The fixed wording `settings.glossary[target]` names, strings only. */
export function appRuntimeGlossary(
	settings: Record<string, JsonValue>,
	target: string,
): Record<string, string> {
	const glossary = settings.glossary;
	const entries = isRecord(glossary) ? glossary[target] : undefined;
	if (!isRecord(entries)) return {};
	return Object.fromEntries(
		Object.entries(entries).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
}
