import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { workspaceWebsitePage } from "./workspace-website-page";

const siteId = "3407c332-a15f-49b6-8c67-5614b34c320b";
const publisher = vi.hoisted(() => vi.fn());
vi.mock("@tedix/db/queries/tools/app-tools", () => ({
	getToolByAppAndToolId: publisher,
}));
vi.mock("@tedix/db/queries/app-records", () => ({
	getAppByIdForOrganization: async () => ({ slug: "cms-example" }),
}));
vi.mock("../rpc/routers/sites-shared", () => ({
	getPlatformCmsApp: async () => ({ id: "cms" }),
	requireCmsSite: async () => ({
		id: siteId,
		slug: "example",
		name: "Example",
		organizationId: "org-example",
		authoringAppId: "author",
	}),
}));

it("pins the sender, page and revision and never writes through a protected site or live entry", async () => {
	const input = {
		siteId,
		id: "home",
		_rev: "rev1",
		data: { title: "Welcome" },
	};
	const request = { action: "sites.editPageDraft", input };
	let status = "draft";
	const fetch = vi.fn(async (_url: string, init: RequestInit) => {
		const body = JSON.parse(String(init.body));
		expect(body).toMatchObject({
			organizationId: "org-example",
			userId: "editor",
		});
		const write = body.request.action === "sites.editPageDraft";
		return Response.json({
			success: true,
			data: {
				item: { id: "home", status, data: write ? input.data : {} },
				_rev: write ? "rev2" : "rev1",
			},
		});
	});
	const context = {
		workspaceAgentTurnId: "turn",
		user: { sub: "editor" },
		env: { CMS: { fetch } },
	} as unknown as BaseContext;
	publisher.mockResolvedValue({
		enabled: true,
		config: { ownedChannelPublish: { connectionLabels: ["example"] } },
	});
	await expect(workspaceWebsitePage(context, request)).rejects.toThrow(
		"owner-authorized Work",
	);
	expect(fetch).not.toHaveBeenCalled();
	publisher.mockResolvedValue({ enabled: true, config: {} });
	await expect(
		workspaceWebsitePage(context, {
			...request,
			input: { ...input, status: "published" },
		}),
	).rejects.toThrow();
	expect(fetch).not.toHaveBeenCalled();
	status = "published";
	await expect(workspaceWebsitePage(context, request)).rejects.toThrow(
		"unpublished page",
	);
	expect(fetch).toHaveBeenCalledTimes(1);
	status = "draft";
	await expect(
		workspaceWebsitePage(context, {
			...request,
			input: { ...input, _rev: "stale" },
		}),
	).rejects.toThrow("current draft");
	expect(fetch).toHaveBeenCalledTimes(2);
	await expect(workspaceWebsitePage(context, request)).resolves.toMatchObject({
		item: { data: input.data, status: "draft" },
		_rev: "rev2",
	});
	expect(fetch).toHaveBeenCalledTimes(4);
	expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1].body)).request).toEqual(
		request,
	);
});
