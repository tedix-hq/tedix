import type { Member } from "@tedix/api-contract/schemas/organization";

/**
 * Active people as picker choices. Apart from the pickers, so the header's
 * camera button does not bring the search list into every first load.
 */
export function activeMemberOptions(
	members: readonly Member[],
	excludedUserId?: string,
): { value: string; label: string }[] {
	const byId = new Map<string, Member>();
	for (const member of members) {
		if (
			member.status === "active" &&
			member.userId &&
			(!excludedUserId ||
				(member.userId !== excludedUserId &&
					member.descopeUserId !== excludedUserId))
		)
			byId.set(member.userId, member);
	}
	const labelCounts = new Map<string, number>();
	for (const { name, email } of byId.values()) {
		const label = name || email;
		labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
	}
	return Array.from(byId, ([value, { name, email }]) => {
		const label = name || email;
		return {
			value,
			label:
				name && (labelCounts.get(label) ?? 0) > 1
					? `${name} (${email})`
					: label,
		};
	}).sort((a, b) => a.label.localeCompare(b.label));
}
