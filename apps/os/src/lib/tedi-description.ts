import type { TediType } from "@tedix/api-contract/schemas/tedi";

const roleLinePattern = /^(?:[-•]\s*)?role:\s*(.*)$/i;

export function tediRoleLabel({
	personality,
	displayName,
	name,
}: Pick<TediType, "personality" | "displayName" | "name">): string {
	return tediDescription(personality) || displayName || name;
}

/** Persona is a fallback only; file headings are never a useful roster role. */
function tediDescription(personality: string | null): string | null {
	const lines = personality?.split("\n").map((value) => value.trim()) ?? [];
	const explicitRole = lines
		.map((line) =>
			line.replace(/[*_`]/g, "").match(roleLinePattern)?.[1]?.trim(),
		)
		.find(Boolean);
	if (explicitRole) return truncateRole(explicitRole);
	const line = lines.find(
		(value) =>
			value &&
			!/^#|^```/.test(value) &&
			!roleLinePattern.test(value.replace(/[*_`]/g, "")) &&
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
	return truncateRole(clean);
}

function truncateRole(role: string): string {
	return role.length > 80 ? `${role.slice(0, 79).trimEnd()}…` : role;
}
