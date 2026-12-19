export class OrganizationGatewaySlugConflictError extends Error {
	constructor(slug: string) {
		super(`MCP gateway slug "${slug}" belongs to another organization`);
		this.name = "OrganizationGatewaySlugConflictError";
	}
}

export function organizationGatewaySlug(
	organizationSlug: string,
	organizationId: string,
): string {
	const suffix = "-unified";
	if (organizationSlug.length + suffix.length <= 63) {
		return `${organizationSlug}${suffix}`;
	}
	const uniquenessSuffix = `-${organizationId.slice(0, 8)}${suffix}`;
	return `${organizationSlug.slice(0, 63 - uniquenessSuffix.length).replace(/-+$/, "")}${uniquenessSuffix}`;
}
