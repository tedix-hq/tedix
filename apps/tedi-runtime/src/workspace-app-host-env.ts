import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { WorkspaceOutputRead } from "./workspace-app-output-read";

export interface PendingAppTrace {
	tailId: string;
	callId?: string;
	traceTokens?: string[];
	organizationId: string;
	workspaceId: string;
	gadgetId: string;
	revisionId: string;
	events: JsonValue[];
}

export interface WorkspaceAppHostEnv {
	LOADER: WorkerLoader;
	SECRETS_MASTER_KEY: string;
	API_SERVICE: Fetcher;
	DB: D1Database;
	WORKSPACE_APP_HOST: DurableObjectNamespace<
		Rpc.DurableObjectBranded & {
			recordTail(trace: PendingAppTrace): Promise<void>;
		}
	>;
	/** Canonical output read on the workspace object; unbound keeps the API capability path. */
	WORKSPACE_OUTPUT_READ?: WorkspaceOutputRead;
}
