import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import { withCoreStoreSteps } from "../src/workflows/core-store-step";

/** Uses every step method our workflows call through the core-store wrapper. */
export class WorkflowStepFixture extends WorkflowEntrypoint<CloudflareEnv> {
	override async run(_event: WorkflowEvent<unknown>, engineStep: WorkflowStep) {
		const step = withCoreStoreSteps(this.env, engineStep);
		const startedAt = await step.do("start", async () => Date.now());
		await step.sleep("pause", 200);
		const sleptMs = await step.do(
			"after-pause",
			async () => Date.now() - startedAt,
		);
		const event = await step.waitForEvent<{ status: string }>("decision", {
			type: "decision",
			timeout: "1 minute",
		});
		const waitedMs = await step.do(
			"after-decision",
			async () => Date.now() - startedAt - sleptMs,
		);
		return { sleptMs, waitedMs, status: event.payload.status };
	}
}

export default {
	fetch: () => new Response(null, { status: 404 }),
};
