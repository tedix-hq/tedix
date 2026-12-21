import { describe, expect, it } from "vite-plus/test";
import {
	createDurableCodeDelegation,
	verifyDurableCodeDelegation,
	type DurableCodeCaller,
} from "./durable-code-delegation";
const tediId = "11111111-1111-4111-8111-111111111111";
const organizationId = "22222222-2222-4222-8222-222222222222";
const now = 1_791_124_574_000;
const binding = {
	tediId,
	organizationId,
	operation: "approve_code_execution" as const,
	arguments: { execution_id: "exec_test" },
};
const caller: DurableCodeCaller = {
	classification: "human",
	principal: {
		authenticated: true,
		verified: true,
		source: "aih-oauth",
		subject: "human-123",
		email: "human@example.com",
		orgId: organizationId,
		scopes: ["mcp:tedis.admin"],
		audiences: ["connect"],
	},
};
const create = () => createDurableCodeDelegation({ ...binding, caller, now });
const verify = (
	envelope: unknown,
	changes: Partial<Parameters<typeof verifyDurableCodeDelegation>[0]> = {},
) =>
	verifyDurableCodeDelegation({
		...binding,
		transport: "trusted-service-binding",
		envelope,
		now,
		...changes,
	});
describe("durable-code request binding", () => {
	it("binds worker, organization, operation, capability and arguments", async () => {
		const envelope = await create();
		expect((await verify(envelope)).ok).toBe(true);
		for (const patch of [
			{ tediId: organizationId },
			{ organizationId: tediId },
			{ operation: "rollback_code_execution" as const },
			{ arguments: { execution_id: "other" } },
		])
			expect(await verify(envelope, patch)).toEqual({
				ok: false,
				reason: "binding_mismatch",
			});
		expect(
			await verify({ ...envelope, capability: "mcp:tedis.write" }),
		).toEqual({ ok: false, reason: "binding_mismatch" });
	});
});

describe("machine durable-code provenance", () => {
	it("rejects approval by machine operators", async () => {
		const envelope = await create();
		for (const classification of [
			"external-agent",
			"tedi",
			"api-key",
			"m2m",
			"service",
		]) {
			const operator = { classification, subject: "machine" };
			expect(await verify({ ...envelope, operator }), classification).toEqual({
				ok: false,
				reason: "binding_mismatch",
			});
		}
	});
});
