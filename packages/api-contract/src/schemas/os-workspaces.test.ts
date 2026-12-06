import { describe, expect, it } from "vite-plus/test";
import {
	OsGadgetManifestSchema,
	OsGadgetManifestWriteSchema,
	OsOutputLibraryPreviewSchema,
	OsBlueprintRequirementsSchema,
} from "./os-workspaces";

describe("Blueprint output slots", () => {
	it("rejects duplicate named slots and collisions with selected resources or legacy defaults", () => {
		const output = {
			gadget: "Editor",
			kind: "document",
			title: "Notes",
			slot: "notes",
		};
		for (const outputs of [
			[output, { ...output, title: "Other" }],
			[
				{ ...output, slot: "output_2" },
				{ gadget: "Editor", kind: "sheet", title: "Data" },
			],
		]) {
			expect(
				OsBlueprintRequirementsSchema.safeParse({ version: 1, outputs })
					.success,
			).toBe(false);
		}
		expect(
			OsBlueprintRequirementsSchema.safeParse({
				version: 1,
				outputs: [output],
				resources: [
					{
						slot: "notes",
						providerId: "tedix",
						resourceType: "output",
						label: "Notes",
					},
				],
			}).success,
		).toBe(false);
		expect(
			OsBlueprintRequirementsSchema.safeParse({
				version: 1,
				outputs: [{ ...output, slot: "Bad Slot" }],
			}).success,
		).toBe(false);
		expect(
			OsBlueprintRequirementsSchema.safeParse({
				version: 1,
				outputs: [{ ...output, kind: "video" }],
			}).success,
		).toBe(false);
	});
});

describe("Built-in app manifest settings", () => {
	it("keeps a bounded inert screenshot and rejects remote or executable preview sources", () => {
		const manifest = {
			entry: "tedix:runtime/v1",
			config: { version: 1 },
			preview: {
				image: "data:image/png;base64,iVBORw0KGgo=",
				alt: "A list of opportunities awaiting review",
			},
		};
		expect(OsGadgetManifestWriteSchema.parse(manifest).preview).toEqual(
			manifest.preview,
		);
		for (const image of [
			"https://example.com/tracker.png",
			"data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
			"data:text/html;base64,PHNjcmlwdD4=",
			`data:image/png;base64,${"A".repeat(100_000)}`,
		]) {
			expect(
				OsGadgetManifestWriteSchema.safeParse({
					...manifest,
					preview: { ...manifest.preview, image },
				}).success,
			).toBe(false);
		}
	});

	it("preserves the Work start-app flag on a validated manifest revision", () => {
		const manifest = OsGadgetManifestWriteSchema.parse({
			entry: "tedix:app/decision-deck",
			navigation: { work: "deck", workDefault: true },
			config: { version: 1 },
		});
		expect(manifest.navigation).toEqual({ work: "deck", workDefault: true });
	});

	it("requires configured projects for the activity feed without constraining stored reads", () => {
		expect(
			OsGadgetManifestWriteSchema.safeParse({
				entry: "tedix:app/activity-feed",
				config: { version: 1, projects: [] },
			}).success,
		).toBe(false);
		expect(
			OsGadgetManifestWriteSchema.safeParse({
				entry: "tedix:app/activity-feed",
				config: {
					version: 1,
					projects: [
						{
							id: "11111111-1111-4111-8111-111111111111",
							label: "Pine Studio",
						},
					],
				},
			}).success,
		).toBe(true);
		expect(
			OsGadgetManifestSchema.safeParse({
				entry: "tedix:app/activity-feed",
				config: { version: 99 },
			}).success,
		).toBe(true);
	});
	const source = {
		label: "Inbox",
		workspaceId: "11111111-1111-4111-8111-111111111111",
		cardSheetPrefix: "Inbox cards ",
		columns: {
			source: "Thread",
			why: "Why",
			useful: "Useful?",
			reason: "Reason",
			done: "Approve action?",
		},
		doIt: "approve",
	};

	it("rejects a card review write whose settings do not match", () => {
		const result = OsGadgetManifestWriteSchema.safeParse({
			entry: "tedix:app/card-review",
			config: { version: 1, sources: [{ ...source, doIt: "post" }] },
		});
		expect(result.success).toBe(false);
		expect(result.error?.issues[0]?.path).toEqual([
			"config",
			"sources",
			"0",
			"doIt",
		]);
	});

	it("accepts valid settings and keeps any stored settings on read", () => {
		const manifest = {
			entry: "tedix:app/card-review",
			config: { version: 1, sources: [source] },
		};
		expect(OsGadgetManifestWriteSchema.parse(manifest).config).toEqual(
			manifest.config,
		);
		expect(
			OsGadgetManifestSchema.parse({ ...manifest, config: { version: 9 } })
				.config,
		).toEqual({ version: 9 });
	});
});

describe("OS output library preview", () => {
	it("represents an openable card without loading content", () => {
		expect(OsOutputLibraryPreviewSchema.parse({ kind: "metadata" })).toEqual({
			kind: "metadata",
		});
	});

	it("represents a server-denied source without carrying content", () => {
		const preview = OsOutputLibraryPreviewSchema.parse({
			kind: "unavailable",
			reason: "source_access_unavailable",
		});
		expect(preview).toEqual({
			kind: "unavailable",
			reason: "source_access_unavailable",
		});
		expect(JSON.stringify(preview)).not.toContain("content");
	});
});

describe("OS output organization fields", () => {
	const baseOutput = {
		id: "4e635290-14cc-40ae-a276-438fff89f70d",
		organizationId: "org_test",
		workspaceId: "1bf27498-9bd1-4ee0-8220-03202ccecc3b",
		kind: "document",
		title: "Notes",
		status: "active",
		currentRevisionId: "954f922a-0dff-429c-b6e4-6bb18e722f58",
		createdByKind: "user",
		createdById: "user_1",
		createdAt: "2026-12-06T13:00:00.000Z",
		updatedAt: "2026-12-06T13:00:00.000Z",
	};

	it("accepts rows from storage that predates pin/folder columns", () => {
		expect(OsOutputSchema.safeParse(baseOutput).success).toBe(true);
	});

	it("accepts null and populated organization fields", () => {
		expect(
			OsOutputSchema.safeParse({
				...baseOutput,
				pinnedAt: null,
				folderPath: null,
			}).success,
		).toBe(true);
		expect(
			OsOutputSchema.safeParse({
				...baseOutput,
				pinnedAt: "2026-12-06T13:30:00.000Z",
				folderPath: "Specs/2026",
			}).success,
		).toBe(true);
	});
});

import {
	OsOutputSchema,
	OsOutputExportFormatSchema,
	osOutputExportFormatsForKind,
} from "./os-workspaces";

describe("portable output export formats", () => {
	it("projects document and sheet formats from the schema used by MCP", () => {
		for (const format of ["markdown", "html", "csv"])
			expect(OsOutputExportFormatSchema.parse(format)).toBe(format);
		expect(osOutputExportFormatsForKind("document")).toEqual([
			"pdf",
			"png",
			"docx",
			"markdown",
			"html",
		]);
		expect(osOutputExportFormatsForKind("sheet")).toEqual([
			"pdf",
			"png",
			"xlsx",
			"csv",
		]);
		expect(osOutputExportFormatsForKind("presentation")).toEqual([
			"pdf",
			"png",
			"pptx",
			"html",
		]);
	});
});

describe("Outbound review app", () => {
	it("validates configurable scope and filters on write, preserves old settings on read", () => {
		const manifest = {
			entry: "tedix:app/outbound-review",
			capabilities: [],
			navigation: { board: true },
			config: {
				version: 1,
				projectId: "33333333-3333-4333-8333-333333333333",
				limit: 25,
				initialStatus: "waiting_on_you",
			},
		};
		expect(OsGadgetManifestWriteSchema.parse(manifest)).toEqual(manifest);
		for (const config of [
			{ version: 2 },
			{ version: 1, limit: 1000 },
			{ version: 1, initialStatus: "approve_and_send" },
			{ version: 1, projectId: "other-tenant" },
		]) {
			expect(
				OsGadgetManifestWriteSchema.safeParse({ ...manifest, config }).success,
			).toBe(false);
			expect(
				OsGadgetManifestSchema.parse({ ...manifest, config }).config,
			).toEqual(config);
		}
	});
});

describe("Work dashboard runtime copy", () => {
	it("refuses on write the scope the dashboard panel would refuse to render", () => {
		const manifest = (scope: unknown) => ({
			entry: "tedix:runtime/v1",
			capabilities: [],
			config: { version: 1, settings: { workView: "dashboard", scope } },
		});
		const projectId = "33333333-3333-4333-8333-333333333333";
		for (const scope of [
			{ kind: "organization" },
			{ kind: "project", projectId },
		])
			expect(
				OsGadgetManifestWriteSchema.safeParse(manifest(scope)).success,
			).toBe(true);
		const missing = OsGadgetManifestWriteSchema.safeParse(
			manifest({ kind: "project" }),
		);
		expect(missing.error?.issues[0]?.path).toEqual([
			"config",
			"settings",
			"scope",
			"projectId",
		]);
		expect(
			OsGadgetManifestSchema.safeParse(manifest({ kind: "project" })).success,
		).toBe(true);
	});
});
