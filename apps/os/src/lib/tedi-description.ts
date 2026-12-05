import type { TediType } from "@tedix/api-contract/schemas/tedi";

export function tediRoleLabel({
	personality,
	displayName,
	name,
}: Pick<TediType, "personality" | "displayName" | "name">): string {
	return tediDescription(personality) ?? (displayName || name);
}

/** Persona is a fallback only; file headings are never a useful roster role. */
export function tediDescription(personality: string | null): string | null {
	const lines = personality?.split("\n").map((value) => value.trim()) ?? [];
	const explicitRole = lines
		.map(
			(line) =>
				line.replace(/[*_`]/g, "").match(/^(?:[-•]\s*)?role:\s*(.+)$/i)?.[1],
		)
		.find(Boolean);
	if (explicitRole) return explicitRole.trim();
	const line = lines.find(
		(value) =>
			value &&
			!/^#|^```/.test(value) &&
			!/\b[\w.-]+\.(?:md|txt|json|ya?ml)\b/i.test(value),
	);
	if (!line) return null;
	const text = line
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/[*_`]/g, "")
		.replace(/^[-•>]\s*/, "")
		.replace(/^you are\s+[^,.]+,\s*(?:an?\s+)?/i, "")
		.replace(/^you are\s+(?:an?\s+)?/i, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!text) return null;
	const sentence = text.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? text;
	const clean = sentence[0]!.toLocaleUpperCase() + sentence.slice(1);
	return clean.length > 80 ? `${clean.slice(0, 79).trimEnd()}…` : clean;
}
