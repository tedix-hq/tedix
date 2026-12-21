import type { RoutingPolicy } from "@tedix/api-contract/schemas/runner-routing";
import { startupCreditKey } from "./scheduler-startup-credits";

export function sharedAccountSlot(
	policy: RoutingPolicy,
	orgId: string | undefined,
	executor: string,
	model: string | undefined,
) {
	if (!policy.sharedAccountSlots) return;
	const route = startupCreditKey(executor, model);
	if (!route) return;
	for (const [name, pool] of Object.entries(policy.sharedAccountSlots)) {
		if (pool.routes.includes(route))
			return {
				name,
				cap: pool.maxRunning,
				key: orgId ? JSON.stringify([orgId, name]) : undefined,
			};
	}
}

export function sharedAccountCapReason(
	{ name, cap }: { name: string; cap: number },
	count: number,
) {
	if (count >= cap)
		return `Shared account ${name} run cap reached (${count}/${cap}); new runs are held`;
}

export const missingSharedAccountOrganization =
	"The Work read did not identify an organization for the shared account";
