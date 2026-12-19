import type { BaseContext } from "../../orpc";
import { buildInternalServiceBindingContext } from "../kernel/internal-service-binding-context";

export function internalDelegationContext(
	context: BaseContext,
	organizationId: string,
): BaseContext {
	return buildInternalServiceBindingContext(context, organizationId);
}
