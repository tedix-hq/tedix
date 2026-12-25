/**
 * The workspace runtime that holds this organization's computer calls and
 * lease details, or undefined where the runtime is not installed.
 */
export function organizationStoreRuntime<Runtime extends object>(
	bindings: object,
	orgId: string,
): Runtime | undefined {
	const { WORKSPACE_RUNTIME } = bindings as { WORKSPACE_RUNTIME?: Runtime };
	return orgId ? WORKSPACE_RUNTIME : undefined;
}
