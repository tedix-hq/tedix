import {
	modelCatalogEntry,
	modelCatalogConfig,
} from "@tedix/api-contract/test/model-catalog";
import type { OsBlueprintRequirements } from "@tedix/api-contract/schemas/os-blueprint-requirements";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

// Store fixtures by tenant so a lookup against the wrong tenant changes the result.
const world = vi.hoisted(() => ({
	skills: new Map<string, Record<string, unknown>>(),
	policies: new Map<string, Record<string, unknown>>(),
	tedis: new Map<string, Record<string, unknown>>(),
	profiles: new Map<string, Record<string, unknown>>(),
	connections: new Set<string>(),
}));
vi.mock("@tedix/db/queries/cognitive/skill-lookups", () => ({
	getSkillEntryBySlug: async (_db: unknown, org: string, slug: string) =>
		world.skills.get(`${org}|${slug}`) ?? null,
}));
vi.mock("@tedix/db/queries/control-plane/definitions", () => ({
	getPolicyPackBySlugForOrganization: async (
		_db: unknown,
		org: string,
		ref: { scope: string; slug: string; version: number },
	) =>
		world.policies.get(`${org}|${ref.scope}|${ref.slug}|${ref.version}`) ??
		null,
	getRuntimeProfileById: async (_db: unknown, id: string) =>
		world.profiles.get(id) ?? null,
	getSystemDefaultRuntimeProfile: async () =>
		world.profiles.get("system-default") ?? null,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediBySlug: async (_db: unknown, org: string, slug: string) =>
		[...world.tedis.values()].find(
			(tedi) => tedi.organizationId === org && tedi.slug === slug,
		) ?? null,
	getTediById: async (_db: unknown, id: string) => world.tedis.get(id) ?? null,
}));
vi.mock("./connection-availability", () => ({
	resolveConnectionAvailability: async (input: {
		organizationId: string;
		ownerUserId: string | null;
		providerId: string;
	}) => {
		const { organizationId, ownerUserId, providerId } = input;
		// All requirements in this test use the "either" scope.
		const connected =
			world.connections.has(`${organizationId}|tenant|${providerId}`) ||
			world.connections.has(`${organizationId}|${ownerUserId}|${providerId}`);
		return connected
			? { connected: true, cause: "connected", reason: "connection is active" }
			: { connected: false, cause: "no_token", reason: "no connection" };
	},
}));

import { resolveOsBlueprintPreflight } from "./os-blueprint-preflight";

const ORG = "org-fictional";
const OTHER_ORG = "org-elsewhere";
const WORKFLOW = "export default async function run() {}";
const frontier = modelCatalogEntry("azure-openai/sample-frontier", {
	tier: "frontier",
	reasoning: true,
});
vi.mock("@tedix/db/queries/model-catalog", () => ({
	getPublishedModelCatalog: async () => modelCatalogConfig([frontier]),
}));

function requirements(
	overrides: Partial<OsBlueprintRequirements> = {},
): OsBlueprintRequirements {
	return {
		version: 1,
		skills: [],
		connections: [],
		policies: [],
		runtime: null,
		layout: null,
		outputs: [],
		...overrides,
	};
}
function preflight(
	reqs: OsBlueprintRequirements | null,
	extra: {
		tediId?: string | null;
		ownerUserId?: string | null;
		skills?: OsBlueprintDefinition["skills"];
	} = {},
) {
	return resolveOsBlueprintPreflight({
		db: {} as never,
		env: {} as never,
		organizationId: ORG,
		blueprintId: "blueprint-1",
		revisionId: "revision-1",
		revision: 3,
		definition: { gadgets: [], requirements: reqs, skills: extra.skills },
		tediId: extra.tediId,
		ownerUserId: extra.ownerUserId,
	});
}
function skillReq(
	slug: string,
	workflowSha256: string | null = null,
): OsBlueprintRequirements["skills"][number] {
	return {
		role: workflowSha256 ? "flow" : "skill",
		slug,
		skillId: `skill-${slug}`,
		revision: 2,
		workflowSha256,
	};
}
function skill(slug: string, fields: Record<string, unknown>, org = ORG) {
	world.skills.set(`${org}|${slug}`, {
		id: `skill-${slug}`,
		revision: 2,
		...fields,
	});
}
function tedi(id: string, fields: Record<string, unknown>) {
	world.tedis.set(id, { id, status: "active", ...fields });
}

beforeEach(() => {
	world.skills.clear();
	world.policies.clear();
	world.tedis.clear();
	world.profiles.clear();
	world.connections.clear();
});

describe("resolveOsBlueprintPreflight", () => {
	it("requires local skills to match their pinned identity, revision and workflow", async () => {
		skill("digest", { files: { "scripts/workflow.ts": WORKFLOW } });
		skill("changed", {
			files: { "scripts/workflow.ts": `${WORKFLOW}\n// edited` },
		});
		skill("no-workflow", {});
		skill("moved", { revision: 5 });
		skill("archived", { lifecycleState: "archived" });
		skill("hijacked", { id: "skill-other" });
		skill("foreign", {}, OTHER_ORG);
		const digest = await sha256Hex(WORKFLOW);

		const result = await preflight(
			requirements({
				skills: [
					skillReq("digest", digest),
					skillReq("changed", digest),
					skillReq("no-workflow", digest),
					skillReq("moved"),
					skillReq("archived"),
					skillReq("hijacked"),
					skillReq("foreign"),
				],
			}),
		);
		expect(
			Object.fromEntries(
				result.decisions.map(({ subject, verdict }) => [subject, verdict]),
			),
		).toEqual({
			"flow:digest": "allowed",
			"flow:changed": "incompatible",
			"flow:no-workflow": "incompatible",
			"skill:moved": "incompatible",
			"skill:archived": "denied",
			"skill:hijacked": "denied",
			"skill:foreign": "missing",
		});
		expect(
			result.decisions.find(({ subject }) => subject === "flow:digest")
				?.resolvedPin,
		).toEqual({ id: "skill-digest", revision: 2, digest });
		expect(result).toMatchObject({
			status: "blocked",
			instantiateAllowed: false,
		});
	});

	it("requires active policy packs at the pinned version in the caller's organization", async () => {
		for (const [org, slug, version, status] of [
			[ORG, "ok", 1, "active"],
			[ORG, "retired", 1, "archived"],
			[ORG, "newer", 2, "active"],
			[OTHER_ORG, "theirs", 1, "active"],
		] as const) {
			world.policies.set(`${org}|organization|${slug}|${version}`, {
				id: `pack-${slug}`,
				version,
				status,
			});
		}
		const result = await preflight(
			requirements({
				policies: ["ok", "retired", "newer", "theirs"].map((slug) => ({
					scope: "organization",
					slug,
					version: 1,
				})),
			}),
		);
		expect(result.decisions.map(({ verdict }) => verdict)).toEqual([
			"allowed",
			"denied",
			"missing",
			"missing",
		]);
		expect(result.instantiateAllowed).toBe(false);
	});

	it("needs configuration when the steward is missing or inactive, and never borrows another organization's tedi", async () => {
		tedi("tedi-foreign", {
			organizationId: OTHER_ORG,
			slug: "operator",
			runtimeProfileId: "profile-1",
		});
		const reqs = requirements({
			steward: { tediSlug: "operator" },
			runtime: { modelRef: null, minTier: "economy", requiresReasoning: false },
		});

		const missing = await preflight(reqs);
		expect(missing.targetTediId).toBeNull();
		expect(
			missing.decisions.map(({ kind, verdict }) => [kind, verdict]),
		).toEqual([
			["assignment", "missing"],
			["model", "missing"],
		]);
		const foreign = await preflight(reqs, { tediId: "tedi-foreign" });
		expect(foreign.decisions).toContainEqual(
			expect.objectContaining({
				kind: "model",
				verdict: "denied",
				resolvedPin: null,
			}),
		);

		tedi("tedi-paused", {
			organizationId: ORG,
			slug: "operator",
			status: "paused",
		});
		const paused = await preflight(
			requirements({
				steward: reqs.steward,
			}),
		);
		expect(paused).toMatchObject({
			status: "needs_configuration",
			instantiateAllowed: false,
		});
	});

	it("denies a steward slug that names another member's personal tedi", async () => {
		tedi("tedi-personal", {
			organizationId: ORG,
			slug: "operator",
			scope: "personal",
			ownerUserId: "user-grace",
		});
		const reqs = requirements({ steward: { tediSlug: "operator" } });

		const other = await preflight(reqs, { ownerUserId: "user-ada" });
		expect(other.decisions[0]).toMatchObject({
			kind: "assignment",
			verdict: "denied",
		});
		expect(other.instantiateAllowed).toBe(false);

		const own = await preflight(reqs, { ownerUserId: "user-grace" });
		expect(own.decisions[0]).toMatchObject({ verdict: "allowed" });
	});

	it("plans local provisioning and reuses only an exact copy of a carried skill", async () => {
		const flow = {
			role: "flow" as const,
			slug: "community-review",
			title: "Community review",
			content: "# Review new posts",
			files: { "scripts/workflow.ts": WORKFLOW },
		};
		world.profiles.set("system-default", {
			id: "system-default",
			slug: "system-default",
			version: 2,
			status: "active",
			config: { modelPolicy: { chatModelRef: frontier.ref } },
		});
		const skillSource = { content: flow.content, files: flow.files };
		skill(flow.slug, skillSource, OTHER_ORG);
		tedi("tedi-foreign", { organizationId: OTHER_ORG, slug: "reviewer" });
		const reqs = requirements({
			steward: { tediSlug: "reviewer", template: { name: "Reviewer" } },
			runtime: { modelRef: null, minTier: "balanced", requiresReasoning: true },
		});

		const fresh = await preflight(reqs, { skills: [flow] });
		expect(fresh.status).toBe("ready");
		expect(
			fresh.decisions.map(({ kind, verdict, resolvedPin }) => [
				kind,
				verdict,
				resolvedPin?.id ?? null,
			]),
		).toEqual([
			["assignment", "allowed", null],
			["skill", "allowed", null],
			// The steward instantiation creates gets the system default profile.
			["model", "allowed", frontier.ref],
		]);

		skill(flow.slug, {
			...skillSource,
			id: "local-copy",
			lifecycleState: "draft",
		});
		const reused = await preflight(null, { skills: [flow] });
		expect(reused.decisions[0]).toMatchObject({
			verdict: "allowed",
			resolvedPin: { id: "local-copy" },
		});
		skill(flow.slug, {
			...skillSource,
			id: "local-copy",
			content: "# Someone else's review",
		});
		const changed = await preflight(null, { skills: [flow] });
		expect(changed.status).toBe("blocked");
	});

	it("counts a user connection only for its owner and never another organization's connection", async () => {
		world.connections.add(`${ORG}|user-ada|mail`);
		world.connections.add(`${OTHER_ORG}|tenant|mail`);
		const reqs = requirements({
			connections: [{ providerId: "mail", tokenScope: "either", scopes: [] }],
		});

		const owner = await preflight(reqs, { ownerUserId: "user-ada" });
		expect(owner.status).toBe("ready");

		for (const ownerUserId of ["user-grace", null]) {
			const withoutAccess = await preflight(reqs, { ownerUserId });
			expect(withoutAccess.status).toBe("needs_consent");
		}
	});
});
