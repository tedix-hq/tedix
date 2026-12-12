import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vite-plus/test";
import { tenantStoreStub } from "@tedix/db/tenant-store/router";
import type { WorkspaceEnv, WorkspaceScope } from "../src/env";
import type { WorkspaceRpc } from "../src/workspace-rpc";

const scope: WorkspaceScope = {
	organizationId: "org_test",
	workspaceId: "22222222-2222-4222-8222-222222222222",
};
const testEnv = env as unknown as WorkspaceEnv;

type Stub = DurableObjectStub &
	WorkspaceRpc & {
		disableActivityProjection(scope: WorkspaceScope): Promise<void>;
		scriptModel(
			scope: WorkspaceScope,
			steps: { text: string }[],
		): Promise<void>;
	};

describe("the scheduled activity push alarm", () => {
	// Other cases drive the alarm by hand; this one waits for the real +1s
	// wake to fire inside the test pool and deliver on its own.
	test("fires and delivers the queued push without a manual wake", async () => {
		const ws = tenantStoreStub(
			testEnv.WORKSPACE,
			testEnv,
			scope,
		) as unknown as Stub;
		await ws.disableActivityProjection(scope);
		await ws.scriptModel(scope, [{ text: "Ready." }]);
		const { turnId } = await ws.sendTurn(scope, {
			actorId: "load-test",
			actorKind: "service",
			text: "Hello",
		});
		await ws.awaitTurn(scope, turnId, 20_000);
		// Well inside the 60-second keepalive horizon: a push delivered here
		// can only have come from the scheduled wake, not the keepalive.
		const deadline = Date.now() + 15_000;
		let pushed: unknown;
		let pending: unknown;
		while (Date.now() < deadline) {
			({ pushed, pending } = await runInDurableObject(
				ws,
				(_instance, state) => ({
					pushed: state.storage.kv.get("test:pushedScope"),
					pending: state.storage.kv.get("pending-activity-push"),
				}),
			));
			if (pushed) break;
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
		expect(pushed).toEqual(scope);
		expect(pending).toBeUndefined();
	});
});
