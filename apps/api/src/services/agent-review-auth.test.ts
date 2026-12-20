import { call, createRouterClient, os } from "@orpc/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import * as z from "zod";
import type { BaseContext } from "../rpc/context";
const mocks = vi.hoisted(() => ({ project: vi.fn(), reference: vi.fn() }));
vi.mock("@tedix/db/queries/projects/crud", () => ({
	getProjectById: mocks.project,
}));
vi.mock("@tedix/db/queries/work-items/project-access", () => ({
	hasProjectWorkItemReference: mocks.reference,
}));
import { withAuth } from "../rpc/orpc-forwarded-identity";

function context(tediId: string) {
	return {
		env: { AGENT_REVIEW_PROJECT_ID: "private-reviews" },
		db: {},
		organizationId: "fictional-org",
		url: new URL("https://api.example.test/rpc/workItems/getById"),
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Tedi-Id": tediId,
		}),
	} as unknown as BaseContext;
}
beforeEach(() => {
	mocks.project.mockReset().mockResolvedValue({
		id: "private-reviews",
		orgId: "fictional-org",
		leadTediId: "fictional-triage",
	});
	mocks.reference.mockImplementation(async (_db, { ids }) =>
		ids.includes("private-work"),
	);
});

it("lets the MCP edge bootstrap without the review database but still fences forwarded calls", async () => {
	mocks.project.mockRejectedValue(
		new Error("Connection terminated unexpectedly"),
	);
	const procedure = os
		.$context<BaseContext>()
		.use(withAuth)
		.handler(async () => "ok");
	const router = {
		apps: { getBySlugWithTools: procedure },
		externalAgentIdentity: { resolveSessionAuth: procedure },
	};
	const client = (headers: Record<string, string>, trusted = true) =>
		createRouterClient(router, {
			context: {
				...context("unused"),
				serviceBindingPrincipal: trusted ? "mcp-edge" : undefined,
				headers: new Headers({ "X-Service-Binding": "true", ...headers }),
			},
		});

	await expect(client({}).apps.getBySlugWithTools()).resolves.toBe("ok");
	await expect(
		client({}).externalAgentIdentity.resolveSessionAuth(),
	).resolves.toBe("ok");
	expect(mocks.project).not.toHaveBeenCalled();

	await expect(
		client({ "X-Tedix-Tedi-Id": "other-worker" }).apps.getBySlugWithTools(),
	).rejects.toThrow("Connection terminated unexpectedly");
	await expect(
		client({
			"X-Tedix-Mcp-Tool-Id": "read_session",
		}).externalAgentIdentity.resolveSessionAuth(),
	).rejects.toThrow("Connection terminated unexpectedly");
	await expect(client({}, false).apps.getBySlugWithTools()).rejects.toThrow(
		"Connection terminated unexpectedly",
	);
	expect(mocks.project).toHaveBeenCalledTimes(3);
});
it("enforces the private input fence through real authentication middleware", async () => {
	const handler = vi.fn(async () => "private report");
	const procedure = os
		.$context<BaseContext>()
		.use(withAuth)
		.input(z.object({ id: z.string() }))
		.handler(handler);
	await expect(
		call(
			procedure,
			{ id: "private-work" },
			{ context: context("other-worker") },
		),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(handler).not.toHaveBeenCalled();
	await expect(
		call(
			procedure,
			{ id: "private-work" },
			{ context: context("fictional-triage") },
		),
	).resolves.toBe("private report");
});
it("enforces the private output fence through real authentication middleware", async () => {
	const procedure = os
		.$context<BaseContext>()
		.use(withAuth)
		.handler(async () => ({
			data: [{ projectId: "private-reviews", description: "private report" }],
		}));
	await expect(
		call(procedure, undefined, { context: context("other-worker") }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});
