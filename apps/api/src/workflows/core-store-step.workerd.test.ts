import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";

// The engine passes the step as a remote stub, which a mocked step cannot
// reproduce: reading a method such as `bind` from it becomes a remote call.
it("sleeps and waits for a later event through the core-store wrapper", async () => {
	const workflow = (env as unknown as { STEP_FIXTURE: Workflow }).STEP_FIXTURE;
	const id = crypto.randomUUID();
	await using engine = await introspectWorkflowInstance(workflow, id);
	const instance = await workflow.create({ id });
	await engine.waitForStepResult({ name: "after-pause" });
	// The decision comes only once the workflow has been waiting for a while.
	await new Promise((resolve) => setTimeout(resolve, 500));
	await instance.sendEvent({
		type: "decision",
		payload: { status: "approved" },
	});
	await engine.waitForStatus("complete");

	const output = (await engine.getOutput()) as {
		sleptMs: number;
		waitedMs: number;
		status: string;
	};
	expect(output.status).toBe("approved");
	expect(output.sleptMs).toBeGreaterThanOrEqual(200);
	expect(output.waitedMs).toBeGreaterThanOrEqual(450);
}, 15_000);
