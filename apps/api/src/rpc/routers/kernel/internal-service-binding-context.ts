import type { BaseContext } from "../../context";

/**
 * Build an internal service-binding context for in-process cognitive-runtime
 * router calls made on the kernel's behalf (child dispatch, child steer-forward,
 * child stop-cascade). The operator request context that reaches the kernel on
 * the MCP/Tedix OS path carries only an acting-user identity with no re-presentable
 * credential for the in-process enqueue/stop (it fails withAuth's strategies →
 * "No valid credentials"). These calls run under the service-binding marker
 * (`X-Service-Binding: true`) with the org threaded via `X-Tedix-Org-Id` and the one scope needed to enqueue or
 * control a tedi run. SAFE: the target tedi is already org-validated by the
 * org-scoped parent run row read, not external input.
 */
export function buildInternalServiceBindingContext(
	context: BaseContext,
	organizationId: string,
): BaseContext {
	const internalHeaders = new Headers();
	internalHeaders.set("X-Service-Binding", "true");
	internalHeaders.set("X-Tedix-Org-Id", organizationId);
	// The caller's own credentials and permissions never travel with the
	// kernel's service principal: the request that reaches here may be an
	// approver's, not the person the work is for. Provenance ids stay.
	const {
		user: _user,
		userId: _userId,
		userRole: _userRole,
		userPermissionOverrides: _userPermissionOverrides,
		crossTenantOverrideActive: _crossTenantOverrideActive,
		oidcScopes: _oidcScopes,
		factoryOperatorApproval: _factoryOperatorApproval,
		apiKey: _apiKey,
		serviceAccount: _serviceAccount,
		tediId: _tediId,
		...rest
	} = context;
	return {
		...rest,
		organizationId,
		headers: internalHeaders,
		authType: "service-binding",
		tediScopes: ["tedis:write"],
	};
}
