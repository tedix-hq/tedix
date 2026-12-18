import { WorkerEntrypoint } from "cloudflare:workers";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import { workspaceStub } from "./workspace-service-stubs";

/**
 * A workspace app capability's output read, bound from the app host: the same
 * canonical hydrated current revision the API composes, served beside the
 * object that owns it. Read-only — the host's session grant authorizes the
 * caller; this entrypoint answers only rows the workspace already owns.
 */
export class WorkspaceOutputReadEntrypoint extends WorkerEntrypoint<WorkspaceEnv> {
	readCurrentOutput(scope: WorkspaceScope, outputId: string) {
		return workspaceStub(this.env, scope).readCurrentWorkspaceOutput(
			scope,
			outputId,
		);
	}
}
