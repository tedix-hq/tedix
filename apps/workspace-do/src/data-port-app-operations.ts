import type {
	AppOperations,
	ListAppOperations,
	RunAppOperation,
} from "@tedix/api-contract/schemas/workspace-app-operation";
import { CallNotApplied } from "./call-failure";
import type { TenantDataPortDeps } from "./data-port-tenant";

interface AppOperationHost {
	deps: Pick<TenantDataPortDeps, "listAppOperations" | "runAppOperation">;
}

export async function listAppOperations(
	host: AppOperationHost,
	input: ListAppOperations,
): Promise<AppOperations> {
	if (!host.deps.listAppOperations)
		throw new CallNotApplied(
			"App steps need a person's workspace conversation",
		);
	return host.deps.listAppOperations(input);
}

export async function runAppOperation(
	host: AppOperationHost,
	input: RunAppOperation,
): Promise<{ result: unknown }> {
	if (!host.deps.runAppOperation)
		throw new CallNotApplied(
			"App steps need a person's workspace conversation",
		);
	return host.deps.runAppOperation(input);
}
