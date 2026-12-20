import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { connectionInstances } from "../schema/connection-instances";
import { organizations } from "../schema/organizations";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	buildOrganizationConnectionLimitsStatement,
	organizationConnectionAllowedResources,
} from "./connection-providers";
import { listOrganizationConnectionInstances } from "./connection-instances";

it("reads each large set once and excludes foreign, personal, missing and mismatched pairs", async () => {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	const policy = [
		{
			resourceType: "github_repository" as const,
			resourceId: "example/repo",
		},
	];
	await db.insert(coreTable(db, organizations)).values([
		{
			id: "org",
			name: "Org",
			slug: "org",
			metadata: {
				connectionResourceLimits: {
					[encodeURIComponent("git/hub")]: policy,
					denied: [],
				},
			},
		},
		{
			id: "other",
			name: "Other",
			slug: "other",
			metadata: { connectionResourceLimits: { denied: policy } },
		},
	]);
	for (const [id, providerId, organizationId, allowedResources] of [
		["slot", "git/hub", "org", policy],
		["unrestricted", "git/hub", "org", null],
		["foreign", "git/hub", "other", policy],
		["personal", "git/hub", null, policy],
	] as const)
		await db.insert(coreTable(db, connectionInstances)).values({
			id,
			providerId,
			organizationId,
			allowedResources,
			ownerUserId: "owner",
			label: id,
			tokenIds: [],
			createdAt: "now",
			updatedAt: "now",
		});
	const reads = vi.spyOn(db, "select");
	const ids = [
		"git/hub",
		"denied",
		...Array.from({ length: 150 }, (_, i) => `missing-${i}`),
		"git/hub",
	];
	const [org] = await buildOrganizationConnectionLimitsStatement(db, ["org"]);
	const policies = organizationConnectionAllowedResources(org, ids);
	expect(reads).toHaveBeenCalledTimes(1);
	expect(policies).toHaveLength(152);
	expect(policies.slice(0, 3)).toEqual([
		{ providerId: "git/hub", allowedResources: policy },
		{ providerId: "denied", allowedResources: [] },
		{ providerId: "missing-0", allowedResources: null },
	]);
	reads.mockClear();
	const pairs = ["slot", "unrestricted", "foreign", "personal", ...ids].map(
		(id) => ({ id, providerId: "git/hub" }),
	);
	pairs.push(
		{ id: "slot", providerId: "wrong" },
		{ id: "slot", providerId: "git/hub" },
	);
	const instances = await listOrganizationConnectionInstances(db, "org", pairs);
	expect(reads).toHaveBeenCalledTimes(1);
	expect(instances.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
		{ id: "slot", providerId: "git/hub", allowedResources: policy },
		{ id: "unrestricted", providerId: "git/hub", allowedResources: null },
	]);
	expect(
		await listOrganizationConnectionInstances(db, "org", [
			{ id: "slot", providerId: "wrong" },
		]),
	).toEqual([]);
	expect(() => organizationConnectionAllowedResources(undefined, ids)).toThrow(
		"Organization not found",
	);
	reads.mockClear();
	expect(organizationConnectionAllowedResources(org, [])).toEqual([]);
	expect(await listOrganizationConnectionInstances(db, "org", [])).toEqual([]);
	expect(reads).not.toHaveBeenCalled();
	reads.mockRestore();
}, 30_000);
