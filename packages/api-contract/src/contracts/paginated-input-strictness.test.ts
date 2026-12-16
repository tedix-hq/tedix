import { describe, expect, test } from "vite-plus/test";
import { appToolsContract } from "./app-tools";
import { appsContract } from "./apps";
import { auditContract } from "./audit";
import { capabilitiesContract } from "./capabilities";
import { directoryContract } from "./directory";
import { growthSnapshotsContract } from "./growth-snapshots";
import { organizationsContract } from "./organizations";
import { projectsContract } from "./projects";
import { rationaleRecordsContract } from "./rationale-records";
import { roleTemplatesContract } from "./role-templates";
import { tediApprovalsContract } from "./tedi-approvals";
import { tediObjectivesContract } from "./tedi-objectives";
import { tedisContract } from "./tedis";

const id = "00000000-0000-4000-8000-000000000001";
const cases = [
	{
		name: "app tools",
		procedure: appToolsContract.list,
		input: { appId: id, query: "search" },
	},
	{ name: "apps", procedure: appsContract.list, input: { organizationId: id } },
	{
		name: "audit",
		procedure: auditContract.search,
		input: { action: "example.read" },
	},
	{
		name: "capabilities",
		procedure: capabilitiesContract.list,
		input: { status: "active" },
	},
	{
		name: "directory",
		procedure: directoryContract.listMyWorkspaces,
		input: {},
	},
	{
		name: "growth snapshots",
		procedure: growthSnapshotsContract.list,
		input: { tediId: id },
	},
	{ name: "organizations", procedure: organizationsContract.list, input: {} },
	{
		name: "my organizations",
		procedure: organizationsContract.listMine,
		input: { activeOnly: false },
	},
	{
		name: "all my organizations",
		procedure: organizationsContract.listAllMine,
		input: { activeOnly: false },
	},
	{
		name: "OS organizations",
		procedure: organizationsContract.listOsMine,
		input: {},
	},
	{
		name: "API keys",
		procedure: organizationsContract.listApiKeys,
		input: { organizationId: id },
	},
	{
		name: "projects",
		procedure: projectsContract.list,
		input: { search: "example" },
	},
	{
		name: "rationale",
		procedure: rationaleRecordsContract.list,
		input: { tediId: id },
	},
	{
		name: "role templates",
		procedure: roleTemplatesContract.list,
		input: { includeArchived: true },
	},
	{
		name: "approvals",
		procedure: tediApprovalsContract.list,
		input: { decidableOnly: true },
	},
	{
		name: "objectives",
		procedure: tediObjectivesContract.list,
		input: { tediId: id },
	},
	{
		name: "tedis",
		procedure: tedisContract.list,
		input: { search: "example", includeRetired: true },
	},
];

describe.each(cases)("$name pagination input", ({ procedure, input }) => {
	const schema = procedure["~orpc"].inputSchemas[0]!;

	test("rejects an undeclared filter instead of returning a broader page", () => {
		const result = schema.safeParse({ ...input, undeclaredFilter: "narrow" });
		expect(result.success).toBe(false);
		if (!result.success)
			expect(result.error.issues).toContainEqual(
				expect.objectContaining({
					code: "unrecognized_keys",
					keys: ["undeclaredFilter"],
				}),
			);
	});
});

describe.each([
	["listMine", organizationsContract.listMine],
	["listAllMine", organizationsContract.listAllMine],
])("organizations.%s activeOnly query string", (_name, procedure) => {
	const schema = procedure["~orpc"].inputSchemas[0]!;

	test("accepts REST query strings and keeps the default", () => {
		expect(schema.parse({ activeOnly: "false" })).toMatchObject({
			activeOnly: false,
		});
		expect(schema.parse({ activeOnly: "true" })).toMatchObject({
			activeOnly: true,
		});
		expect(schema.parse({ activeOnly: false })).toMatchObject({
			activeOnly: false,
		});
		expect(schema.parse({})).toMatchObject({ activeOnly: true });
	});
});
