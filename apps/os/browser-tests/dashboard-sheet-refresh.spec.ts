import assert from "node:assert/strict";
import { CATALOG_SURFACE_ENTRY } from "@tedix/api-contract/schemas/os-catalog-surface";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer();
try {
	const browser = await chromium.launch();
	try {
		const owner = await browser.newContext();
		const member = await browser.newPage({
			viewport: { width: 390, height: 844 },
		});
		const editor = await owner.newPage();
		const overview = await owner.newPage();
		async function rpc<T>(method: string, input: unknown): Promise<T> {
			const response = await editor.request.post(
				`${server.origin}/api/rpc/osWorkspaces/${method}`,
				{ data: { json: input } },
			);
			assert(response.ok(), `${method}: ${await response.text()}`);
			return (await response.json()).json;
		}
		const { workspace } = await rpc<{ workspace: { id: string } }>(
			"workspaces/create",
			{ name: "Overview refresh", visibility: "org" },
		);
		const sheet = (column: string, value: number) => ({
			kind: "sheet",
			columns: [column],
			rows: [[value]],
		});
		const { output, revision: initial } = await rpc<{
			output: { id: string };
			revision: { id: string };
		}>("outputs/create", {
			workspaceId: workspace.id,
			title: "Totals",
			kind: "sheet",
			content: sheet("Total", 220),
		});
		await rpc("resources/create", {
			workspaceId: workspace.id,
			slot: "totals",
			selection: {
				providerId: "tedix",
				resourceType: "output",
				providerResourceId: output.id,
				connectionScope: "tenant",
				name: "Totals",
				metadata: {},
			},
		});
		const { gadget } = await rpc<{
			gadget: { id: string; workspaceId: string; name: string };
		}>("gadgets/create", {
			workspaceId: workspace.id,
			name: "Revenue overview",
		});
		const manifest = {
			entry: CATALOG_SURFACE_ENTRY,
			capabilities: [],
			config: {
				version: 1,
				title: "Revenue overview",
				dataSources: { totals: { slot: "totals" } },
				root: "metrics",
				elements: {
					metrics: {
						type: "MetricGrid",
						metrics: [
							{
								label: "Total",
								value: {
									$sheet: { source: "totals", op: "latest", column: "Total" },
								},
							},
							{
								label: "Revised total",
								value: {
									$sheet: {
										source: "totals",
										op: "latest",
										column: "Revised total",
									},
								},
							},
						],
					},
				},
			},
		};
		const { revision } = await rpc<{
			revision: { id: string; revision: number };
		}>("gadgets/revise", {
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			manifest,
		});

		// The sample server doesn't redeem newly created app shares. Supply the
		// receipt at that boundary; both browsers use real fixture sheet RPCs.
		let pinned = false;
		await member.route(/\/api\/os-shared\/(redeem|session)$/, (route) =>
			route.fulfill({
				json: {
					sessionToken: "sample-dashboard-session",
					share: {
						id: "sample-dashboard",
						resourceType: "gadget",
						access: "organization",
						role: "use",
						effectiveRole: "use",
						revisionMode: pinned ? "pinned" : "living",
						note: null,
						policyReason: null,
					},
					resource: {
						type: "gadget",
						gadget,
						revision: { ...revision, manifest },
						...(pinned && { sheetRevisions: { totals: initial.id } }),
					},
				},
			}),
		);
		const openShare = () =>
			member.goto(`${server.origin}/shared#token=sample-dashboard`);
		await Promise.all([
			overview.goto(
				`${server.origin}/workspace/${workspace.id}?workpiece=gadget:${gadget.id}`,
			),
			openShare(),
		]);
		const value = (page: typeof overview, text: string) =>
			page
				.locator("[data-catalog-surface] dd")
				.getByText(text, { exact: true })
				.waitFor({ timeout: 10_000 });
		await Promise.all([value(overview, "220"), value(member, "220")]);
		await rpc("outputs/revise", {
			outputId: output.id,
			content: sheet("Revised total", 812),
		});
		await Promise.all([value(overview, "812"), value(member, "812")]);
		assert.equal(
			await member
				.locator("[data-catalog-surface] dd")
				.getByText("220", { exact: true })
				.count(),
			0,
		);

		pinned = true;
		await openShare();
		await value(member, "220");
		await rpc("outputs/revise", {
			outputId: output.id,
			content: sheet("Revised total", 913),
		});
		await value(overview, "913");
		await value(member, "220");
		await openShare();
		await value(member, "220");
		console.log(
			"PASS: the workspace view and independent shared reader followed the saved rename; the saved share kept 220 before and after reopening.",
		);
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
