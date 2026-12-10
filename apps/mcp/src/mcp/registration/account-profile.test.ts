import { describe, expect, it } from "vite-plus/test";
import {
	accountProfileResult,
	accountProfileTool,
	registerAccountProfile,
} from "./account-profile";
import type { CallerIdentity, ServerContext } from "../server-context";

const caller = {
	authType: "oauth",
	userId: "U-stable-subject",
	email: "owner@example.test",
	organizationId: "org-one",
} as NonNullable<CallerIdentity>;
describe("credential-scoped account profile", () => {
	it("registers the same profile contract and captures only the current request's caller", async () => {
		let callback: (args: unknown) => unknown;
		const agent = {
			appMetadata: { mcpConfig: { authMode: "authenticated" } },
			callerIdentity: caller,
			registeredTools: new Map(),
			authRequiredTools: new Set(),
			server: {
				registerTool(
					name: string,
					config: Record<string, unknown>,
					handler: typeof callback,
				) {
					expect(name).toBe("get_profile");
					expect(config._meta).toEqual(accountProfileTool._meta);
					callback = handler;
					return {};
				},
			},
		} as unknown as ServerContext;
		registerAccountProfile(agent);
		expect(
			((await callback!({})) as ReturnType<typeof accountProfileResult>)
				.structuredContent!.id,
		).toBe(caller.userId);
	});
});
