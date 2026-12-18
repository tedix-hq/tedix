/// <reference path="../../worker-configuration.d.ts" />

export async function queueTediMcpAccessHealthWorkflow(
	env: CloudflareEnv,
): Promise<void> {
	const instance = await env.TEDI_MCP_ACCESS_HEALTH_WORKFLOW.create({
		params: {
			source: "cron",
			repairInvalid: true,
			dryRun: false,
			includeSkipped: false,
		},
	});
	console.log(
		`[Scheduled] Tedi MCP access health workflow queued: ${instance.id}`,
	);
}
