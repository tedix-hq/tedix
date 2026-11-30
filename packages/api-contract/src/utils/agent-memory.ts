/** The legacy Agent Memory profile is scoped to the organization and tedi. */
export function agentMemoryProfileName(orgId: string, tediId: string): string {
	return `org-${orgId}-tedi-${tediId}`;
}
