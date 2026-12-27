import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";

// The Workflows engine instantiates the exported class with (ctx, env) and
// calls `run(event, step)`. None of the implementations define custom
// constructors or extra engine-facing methods, so delegating `run` to a
// dynamically imported instance is behavior-preserving while keeping the
// workflow module graphs off the startup path.

type WorkflowImplClass = new (
	ctx: ExecutionContext,
	env: CloudflareEnv,
) => {
	run(event: never, step: WorkflowStep): Promise<unknown>;
};

abstract class LazyWorkflow extends WorkflowEntrypoint<CloudflareEnv> {
	protected abstract loadImpl(): Promise<WorkflowImplClass>;

	override async run(
		event: Readonly<WorkflowEvent<unknown>>,
		step: WorkflowStep,
	): Promise<unknown> {
		const [{ withCoreStore }, { withLogArchive }] = await Promise.all([
			import("@tedix/db/core-store/scope"),
			import("./services/api-log-archive"),
		]);
		return withCoreStore(
			this.env,
			withLogArchive(this.env, async () => {
				const Impl = await this.loadImpl();
				return new Impl(this.ctx, this.env).run(event as never, step);
			}),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
}

export class ApprovalWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/approval-workflow");
		return m.ApprovalWorkflow as unknown as WorkflowImplClass;
	}
}
export class CatalogDriftWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/catalog-drift-workflow");
		return m.CatalogDriftWorkflow as unknown as WorkflowImplClass;
	}
}
export class CatalogIntegrityWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/catalog-integrity-workflow");
		return m.CatalogIntegrityWorkflow as unknown as WorkflowImplClass;
	}
}
export class CatalogSyncWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/catalog-sync-workflow");
		return m.CatalogSyncWorkflow as unknown as WorkflowImplClass;
	}
}
export class ContentIngestionWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/content-ingestion");
		return m.ContentIngestionWorkflow as unknown as WorkflowImplClass;
	}
}
export class ContentSyncWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/content-sync");
		return m.ContentSyncWorkflow as unknown as WorkflowImplClass;
	}
}
export class CmsDeprovisionWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/cms-deprovision-workflow");
		return m.CmsDeprovisionWorkflow as unknown as WorkflowImplClass;
	}
}
export class GraphProjectionDrainWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/graph-projection-drain-workflow");
		return m.GraphProjectionDrainWorkflow as unknown as WorkflowImplClass;
	}
}
export class GraphGdsRefreshWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/graph-gds-refresh-workflow");
		return m.GraphGdsRefreshWorkflow as unknown as WorkflowImplClass;
	}
}
export class KernelGoalLoopWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/kernel-goal-loop-workflow");
		return m.KernelGoalLoopWorkflow as unknown as WorkflowImplClass;
	}
}
export class McpEvalWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/mcp-eval-workflow");
		return m.McpEvalWorkflow as unknown as WorkflowImplClass;
	}
}
export class McpScanWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/mcp-scan-workflow");
		return m.McpScanWorkflow as unknown as WorkflowImplClass;
	}
}
export class MemoryReflectionWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/memory-reflection-workflow");
		return m.MemoryReflectionWorkflow as unknown as WorkflowImplClass;
	}
}
export class OpenApiSyncWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/openapi-sync-workflow");
		return m.OpenApiSyncWorkflow as unknown as WorkflowImplClass;
	}
}
export class TediMcpAccessHealthWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/tedi-mcp-access-health-workflow");
		return m.TediMcpAccessHealthWorkflow as unknown as WorkflowImplClass;
	}
}
export class ToolSchemaSyncWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/tool-schema-sync-workflow");
		return m.ToolSchemaSyncWorkflow as unknown as WorkflowImplClass;
	}
}
export class McpToolTestWorkflow extends LazyWorkflow {
	protected async loadImpl(): Promise<WorkflowImplClass> {
		const m = await import("./workflows/tool-test-workflow");
		return m.McpToolTestWorkflow as unknown as WorkflowImplClass;
	}
}
