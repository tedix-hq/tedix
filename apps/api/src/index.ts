// Cloudflare loads this module at startup. Keep the app and workflow
// implementations behind dynamic imports in the entrypoints below.
import { env as workerEnv, waitUntil } from "cloudflare:workers";
import { installCoreChangeSink } from "@tedix/db/core-store/work-change";
import { loadD1ClientOnDemand } from "@tedix/db/d1-client-factory";
import { stripServiceBindingMarker } from "@tedix/worker-kit/request-auth";
import { runQueue, runScheduled } from "./placed-job-runner";
import { runQueuePlaced, runScheduledPlaced } from "./placed-relay";
import { announceCoreChanges } from "./services/work-change-signal";
import { serveFetch } from "./worker-fetch";

// Every D1 access here runs inside withCoreStore, which loads the D1 client,
// so Postgres requests (the MCP grant check above all) skip the D1 schema.
loadD1ClientOnDemand();

// Writes throughout this Worker wake Work Item and workspace waiters.
installCoreChangeSink((changes) =>
	announceCoreChanges(workerEnv, changes, waitUntil),
);

// Durable Objects (wrangler.jsonc durable_objects bindings) must be exported
// as concrete classes at startup; their import graph is the eager floor.
// KERNEL binding → KernelDOv4 (migration v9 force-restart rename; the
// conceptual `KernelDO` survives as a type alias in kernel-do.ts).
export { KernelDOv4 } from "./kernel/kernel-do";
export { KernelVoiceDO } from "./kernel/kernel-voice-do";
export { KernelVoiceInputDO } from "./kernel/kernel-voice-input-do";
// Bound as MACHINE_CONNECTIONS where an installation has the connection
// service; without the binding the class is exported and never used.
export { MachineConnectionDO } from "./services/machine-connection-do";
// Export router type for typed client generation
export type { ApiRouter } from "./rpc/routers/index";
export { InternalEntrypoint } from "./internal-entrypoint";
export { McpEntrypoint } from "./mcp-entrypoint";
export { PlacedJobRunner } from "./placed-job-runner";
export { WorkspaceConnectionsEntrypoint } from "./workspace-connections-entrypoint";
export {
	ApprovalWorkflow,
	CatalogDriftWorkflow,
	CatalogIntegrityWorkflow,
	CatalogSyncWorkflow,
	CmsDeprovisionWorkflow,
	ContentIngestionWorkflow,
	ContentSyncWorkflow,
	GraphGdsRefreshWorkflow,
	GraphProjectionDrainWorkflow,
	KernelGoalLoopWorkflow,
	McpEvalWorkflow,
	McpScanWorkflow,
	McpToolTestWorkflow,
	MemoryReflectionWorkflow,
	OpenApiSyncWorkflow,
	TediMcpAccessHealthWorkflow,
	ToolSchemaSyncWorkflow,
} from "./workflow-entrypoints";

export default {
	fetch(
		request: Request,
		env: CloudflareEnv,
		ctx: ExecutionContext,
	): Promise<Response> {
		return serveFetch(stripServiceBindingMarker(request), env, ctx);
	},
	async scheduled(
		controller: ScheduledController,
		env: CloudflareEnv,
		ctx: ExecutionContext,
	): Promise<void> {
		await runScheduledPlaced(controller, env, ctx, runScheduled);
	},
	async queue(
		batch: Parameters<typeof runQueuePlaced>[0],
		env: CloudflareEnv,
		ctx: ExecutionContext,
	): Promise<void> {
		await runQueuePlaced(batch, env, ctx, runQueue);
	},
};
