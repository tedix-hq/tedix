import type { BaseContext } from "../../orpc";
import { actingMemberSubject } from "../../../services/acting-member";
import { buildInternalServiceBindingContext } from "../kernel/internal-service-binding-context";

export function internalDelegationContext(
	context: BaseContext,
	organizationId: string,
): BaseContext {
	return buildInternalServiceBindingContext(context, organizationId);
}

export function internalDelegationRetryContext(
	context: BaseContext,
	organizationId: string,
): BaseContext {
	// Resolve the billing subject before replacing the caller's credentials.
	return {
		...internalDelegationContext(context, organizationId),
		descopeUserId: actingMemberSubject(context),
	};
}
