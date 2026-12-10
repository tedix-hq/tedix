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
const create = (
	changes: Partial<Parameters<typeof createDurableCodeDelegation>[0]> = {},
) => createDurableCodeDelegation({ ...binding, caller, now, ...changes });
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
	const machines: DurableCodeCaller[] = [
		{
			classification: "external-agent",
			principal: {
				...caller.principal,
				source: "service-binding",
				subject: "external-agent",
				clientId: "external-client",
			},
		},
		{
			classification: "tedi",
			principal: {
				...caller.principal,
				source: "tedi-jwt",
				subject: "worker",
				tediId: "worker",
			},
		},
		{
			classification: "tedi",
			principal: {
				...caller.principal,
				source: "service-binding",
				subject: "worker",
				tediId: "worker",
			},
		},
		{
			classification: "api-key",
			principal: { ...caller.principal, source: "api-key", subject: "key-id" },
		},
		{
			classification: "m2m",
			principal: {
				...caller.principal,
				source: "aih-m2m",
				subject: "machine",
				clientId: "machine-client",
			},
		},
		{
			classification: "service",
			principal: {
				...caller.principal,
				source: "service-binding",
				subject: "service",
				clientId: "service-client",
			},
		},
	];
	it("rejects forged machine operator resolutions at verification", async () => {
		const envelope = await create();
		for (const machine of machines) {
			expect(
				(
					await verify({
						...envelope,
						operator: {
							classification: machine.classification,
							subject: machine.principal.subject,
						},
					})
				).ok,
			).toBe(false);
		}
	});
});
