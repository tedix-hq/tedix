import { implement } from "@orpc/server";
import { descopeAihContract } from "@tedix/api-contract/contracts/descope-aih";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

export const descopeAihOs =
	implement(descopeAihContract).$context<BaseContext>();
export const authedOs = descopeAihOs.use(withAuth);

function isInternalServicePrincipal(context: BaseContext): boolean {
	return context.authType === "service-binding";
}

export function assertAihManagementAccess(context: BaseContext): void {
	if (isInternalServicePrincipal(context) || isPlatformPrincipal(context)) {
		return;
	}

	throw createError(
		ErrorCodes.FORBIDDEN,
		"Descope AIH management requires platform-admin authority or service binding",
	);
}

export function sortedUnique(
	values: Iterable<string | null | undefined>,
): string[] {
	return [...new Set([...values].filter(Boolean) as string[])].sort();
}

export function sameStringSet(a: string[], b: string[]): boolean {
	const left = sortedUnique(a);
	const right = sortedUnique(b);
	return (
		left.length === right.length && left.every((value, i) => value === right[i])
	);
}
