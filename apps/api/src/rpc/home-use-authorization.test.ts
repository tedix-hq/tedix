import { call, os } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import {
	AUTHZ,
	withBillingFiguresPerReader,
	withQuotedReadsWithheld,
} from "./orpc-authorization";
import { type BaseContext } from "./orpc";

const useHome = os
	.$context<BaseContext>()
	.use(AUTHZ.homeUse)
	.handler(() => "ok");
const configure = os
	.$context<BaseContext>()
	.use(AUTHZ.tedisWrite)
	.handler(() => "ok");

describe("conversation use without worker configuration", () => {
	it("lets a member use Home while denying worker configuration", async () => {
		const context = {
			authType: "user",
			userRole: "member",
			user: { sub: "member", roles: ["member"], permissions: [] },
		} as BaseContext;
		await expect(call(useHome, undefined, { context })).resolves.toBe("ok");
		await expect(call(configure, undefined, { context })).rejects.toMatchObject(
			{ code: "FORBIDDEN" },
		);
	});
	it.each([[], ["os:read"], ["tedis:update"]])(
		"denies a caller without conversation-use permission: %j",
		async (permissions) => {
			const context = {
				authType: "user",
				user: { sub: "viewer", roles: [], permissions },
			} as BaseContext;
			await expect(call(useHome, undefined, { context })).rejects.toMatchObject(
				{ code: "FORBIDDEN" },
			);
		},
	);
	it("does not inherit another tenant's os:run claim", async () => {
		const context = {
			authType: "user",
			crossTenantOverrideActive: true,
			user: { sub: "foreign", roles: ["member"], permissions: ["os:run"] },
		} as BaseContext;
		await expect(call(useHome, undefined, { context })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
	it("preserves the machine write scope instead of granting apps-only keys chat", async () => {
		for (const scopes of [["tedis:read"], ["apps:write"], []]) {
			await expect(
				call(useHome, undefined, {
					context: { authType: "apikey", apiKey: { scopes } } as BaseContext,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		await expect(
			call(useHome, undefined, {
				context: {
					authType: "apikey",
					apiKey: { scopes: ["tedis:write"] },
				} as BaseContext,
			}),
		).resolves.toBe("ok");
	});
});

describe("a Work request that quotes a billing read", () => {
	const request = {
		id: "request_a",
		prompt: "Which plan?\nget_org_usage returned 4177 credits.",
	};
	const read = os
		.$context<BaseContext>()
		.use(withQuotedReadsWithheld)
		.handler(() => request);
	const person = (role: string) =>
		({
			authType: "user",
			userRole: role,
			user: { sub: role, roles: [role], permissions: [] },
		}) as BaseContext;

	it("shows the figures only to a signed-in person with billing access", async () => {
		expect(await call(read, undefined, { context: person("admin") })).toEqual(
			request,
		);
		const agents = {
			authType: "service-binding",
			tediScopes: ["billing:read", "tedis:read"],
		} as BaseContext;
		for (const context of [person("member"), person("viewer"), agents]) {
			const answer = await call(read, undefined, { context });
			expect(answer.prompt).toContain("Which plan?");
			expect(answer.prompt).not.toContain("4177");
		}
		expect(request.prompt).toContain("4177");
	});

	it("leaves the figures out of a Work Item, but keeps an agent's task whole", async () => {
		const item = {
			description: "Fix it.\nget_org_usage returned 4177 credits.",
			summary: "Read list_invoices: €4177, then get_org_usage: 4177 tokens.",
		};
		const readItem = os
			.$context<BaseContext>()
			.use(withBillingFiguresPerReader)
			.handler(() => item);
		const shown = (context: BaseContext) =>
			call(readItem, undefined, { context });
		const member = await shown(person("member"));
		expect(JSON.stringify(member)).not.toContain("4177");
		expect(member.description).toContain("Fix it.");
		expect(member.summary).toContain("Read list_invoices: ");
		const agent = await shown({ authType: "service-binding" } as BaseContext);
		expect(agent.description).toBe(item.description);
		expect(agent.summary).not.toContain("4177");
	});
});
