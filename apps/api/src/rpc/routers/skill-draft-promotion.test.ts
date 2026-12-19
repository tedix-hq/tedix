import { createRouterClient } from "@orpc/server";
import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { skillsRequestDraftPromotion } from "./skill-draft-promotion";

vi.mock("@tedix/db/queries/cognitive/skill-lookups", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/cognitive/skill-lookups")>()),
	getSkillEntry: vi.fn(async () => ({
		id: "skill-1",
		tags: ["flow-ephemeral"],
		lifecycleState: "active",
	})),
}));

vi.mock("@tedix/db/queries/approval-reads", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/approval-reads")>()),
	getApprovalRequestById: vi.fn(async () => undefined),
}));

it("returns a conflict for a non-draft flow with no existing promotion request", async () => {
	const requestDraftPromotion = createRouterClient(
		skillsRequestDraftPromotion,
		{
			context: {
				authType: "apikey",
				apiKey: { id: "key-1", name: "test", scopes: ["tedis:write"] },
				organizationId: "org-1",
				db: {},
				env: { ENVIRONMENT: "test" },
				headers: new Headers(),
				url: new URL("https://api.test/rpc/skills"),
				rateLimiter: { limit: async () => ({ success: true }) },
			} as BaseContext,
		},
	);

	await expect(
		requestDraftPromotion({ skillId: "skill-1" }),
	).rejects.toMatchObject({
		code: "CONFLICT",
		message: "This flow is already active; only a draft can ask to be kept",
	});
});
