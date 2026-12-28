import {
	apps,
	organizationMembers,
	organizations,
} from "../schema-pg/tables/access";
import { createMigratedPostgres } from "../test/test-postgres";
import type { OrganizationMetadata } from "@tedix/api-contract/schemas/organization-metadata";
import { onTestFinished, describe, expect, it } from "vite-plus/test";

import {
	getOrganizationAggregatorGateways,
	getUserOrganizationMemberships,
	getUserOsMemberships,
} from "./member-memberships";

const NOW = "2026-08-16T00:00:00.000Z";

async function setup() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	return db;
}

async function seed(
	db: Awaited<ReturnType<typeof setup>>,
	input: {
		id: string;
		slug: string;
		os?: boolean;
		status?: "active" | "invited" | "deactivated";
		lastActiveAt?: string;
		retiredAt?: string;
		cancelledAt?: string;
	},
) {
	await db.insert(organizations).values({
		id: input.id,
		name: `Organization ${input.slug}`,
		slug: input.slug,
		features: input.os === undefined ? undefined : { os: input.os },
		createdAt: NOW,
		updatedAt: NOW,
		metadata:
			input.retiredAt || input.cancelledAt
				? ({
						...(input.retiredAt ? { retiredAt: input.retiredAt } : {}),
						...(input.cancelledAt ? { cancelledAt: input.cancelledAt } : {}),
					} as OrganizationMetadata)
				: undefined,
	});
	await db.insert(organizationMembers).values({
		id: `member-${input.id}`,
		organizationId: input.id,
		userId: "U-launcher",
		email: "member@example.com",
		role: "member",
		status: input.status ?? "active",
		lastActiveAt: input.lastActiveAt ?? NOW,
		createdAt: NOW,
		updatedAt: NOW,
	});
}

describe("getUserOsMemberships", () => {
	it("returns only the user's launchable organizations, most recently active first", async () => {
		const db = await setup();
		await seed(db, { id: "org-old", slug: "old", os: true });
		await seed(db, {
			id: "org-live",
			slug: "live",
			os: true,
			lastActiveAt: "2026-08-16T03:00:00.000Z",
		});
		await seed(db, { id: "org-unprovisioned", slug: "unprovisioned" });
		await seed(db, { id: "org-off", slug: "off", os: false });
		await seed(db, {
			id: "org-inactive",
			slug: "inactive",
			os: true,
			status: "deactivated",
		});
		await seed(db, {
			id: "org-retired",
			slug: "retired",
			os: true,
			retiredAt: NOW,
		});
		await seed(db, {
			id: "org-cancelled",
			slug: "cancelled",
			os: true,
			cancelledAt: NOW,
		});

		await expect(getUserOsMemberships(db, "U-none")).resolves.toEqual([]);
		await expect(getUserOsMemberships(db, "U-launcher")).resolves.toEqual([
			{
				organizationId: "org-live",
				organizationName: "Organization live",
				organizationSlug: "live",
				organizationLogoUrl: null,
			},
			expect.objectContaining({ organizationSlug: "old" }),
		]);
	});
});

describe("getUserOrganizationMemberships", () => {
	it("omits organizations that are cancelled or retired", async () => {
		const db = await setup();
		await seed(db, { id: "org-live", slug: "live", os: true });
		await seed(db, {
			id: "org-cancelled",
			slug: "cancelled",
			os: true,
			cancelledAt: NOW,
		});
		await seed(db, {
			id: "org-retired",
			slug: "retired",
			os: true,
			retiredAt: NOW,
		});

		for (const activeOnly of [true, false]) {
			const memberships = await getUserOrganizationMemberships(
				db,
				"U-launcher",
				{ activeOnly },
			);
			expect(memberships.map((row) => row.organizationId)).toEqual([
				"org-live",
			]);
		}
	});
});

describe("getOrganizationAggregatorGateways", () => {
	it("recognizes a fresh unified gateway that initially aggregates only its tedi", async () => {
		const db = await setup();
		await db.insert(organizations).values({
			id: "org-gateway",
			name: "Gateway Organization",
			slug: "gateway",
			createdAt: NOW,
			updatedAt: NOW,
		});
		await db.insert(apps).values({
			id: "app-gateway",
			organizationId: "org-gateway",
			name: "Gateway Unified MCP",
			slug: "team-gateway",
			visibility: "private",
			discoveryStatus: "pending",
			metadata: {
				mcpConfig: {
					authMode: "authenticated",
					codeMode: true,
					descopeResourceId: "MS-gateway",
					aggregateTedis: [{ slug: "tedi-first", surface: "full" }],
				},
			},
			createdAt: NOW,
			updatedAt: NOW,
		});

		const gateways = await getOrganizationAggregatorGateways(db, [
			"org-gateway",
		]);
		expect(gateways.get("org-gateway")).toMatchObject({
			slug: "team-gateway",
			mcpServerId: "MS-gateway",
		});
	});
});
