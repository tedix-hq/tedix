import type {
	OutputOperation,
	OutputQuery,
	OutputQueryResult,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import { readDurableObjectJurisdiction } from "@tedix/worker-kit/durable-objects";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import { workspaceStub } from "./workspace-service-stubs";

export function outputQuery<K extends OutputOperation>(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
	query: OutputQuery<K>,
): Promise<OutputQueryResult<K>> {
	// A local run has no jurisdiction; everywhere else a new store must be in the EU.
	if (
		query.op === "initialize" &&
		env.ENVIRONMENT !== "development" &&
		readDurableObjectJurisdiction(env) !== "eu"
	)
		throw new Error("Empty workspace initialization requires EU jurisdiction");
	return workspaceStub(env, scope).outputQuery(scope, query);
}
