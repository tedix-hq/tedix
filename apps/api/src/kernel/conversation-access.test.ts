import type { DbClient } from "@tedix/db/client";
import type { KernelConversationGrant } from "@tedix/db/schema";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveKernelConversationAccess } from "./conversation-access";

function dbReturning(rows: KernelConversationGrant[]): DbClient {
	const limit = () => Promise.resolve(rows);
	const where = () => ({ limit });
	const from = () => ({ where });
	const select = () => ({ from });
	return { select } as unknown as DbClient;
}

function dbThrowing(error: unknown): DbClient {
	const select = () => {
		throw error;
	};
	return { select } as unknown as DbClient;
}

const baseInput = {
	conversationId: "conv-1",
	organizationId: "org-1",
	descopeUserId: "user-1",
	required: "read" as const,
};

describe("resolveKernelConversationAccess", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("DENIES access when the grants query hits a missing table", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const db = dbThrowing(
			new Error("D1_ERROR: no such table: kernel_conversation_grants"),
		);

		await expect(
			resolveKernelConversationAccess(db, baseInput),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});

	it("logs only safe exception topology when denying on a DB error", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const db = dbThrowing(
			new Error("private SQL and parameter text", {
				cause: new TypeError("private provider token"),
			}),
		);

		await expect(
			resolveKernelConversationAccess(db, baseInput),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(errorSpy).toHaveBeenCalledOnce();
		expect(errorSpy).toHaveBeenCalledWith({
			component: "api.kernel.conversation-access",
			event: "conversation_access_lookup_failed",
			exception: { type: "Error", cause: { type: "TypeError" } },
		});
		const logged = JSON.stringify(errorSpy.mock.calls);
		for (const privateValue of [
			"private SQL and parameter text",
			"private provider token",
			baseInput.organizationId,
			baseInput.conversationId,
			baseInput.descopeUserId,
		])
			expect(logged).not.toContain(privateValue);
	});

	it("grants access to a matching grantee at sufficient rank", async () => {
		const db = dbReturning([
			{
				granteeDescopeUserId: "user-1",
				access: "edit",
			} as KernelConversationGrant,
		]);

		const decision = await resolveKernelConversationAccess(db, baseInput);

		expect(decision.allowed).toBe(true);
		expect(decision.access).toBe("edit");
		expect(decision.policy).toBe("grant");
	});

	it("denies a user who has no matching grant on a granted conversation", async () => {
		const db = dbReturning([
			{
				granteeDescopeUserId: "someone-else",
				access: "owner",
			} as KernelConversationGrant,
		]);

		const decision = await resolveKernelConversationAccess(db, baseInput);

		expect(decision.allowed).toBe(false);
		expect(decision.policy).toBe("grant");
	});

	it("denies when required rank exceeds the grantee's access", async () => {
		const db = dbReturning([
			{
				granteeDescopeUserId: "user-1",
				access: "read",
			} as KernelConversationGrant,
		]);

		const decision = await resolveKernelConversationAccess(db, {
			...baseInput,
			required: "owner",
		});

		expect(decision.allowed).toBe(false);
	});
});
