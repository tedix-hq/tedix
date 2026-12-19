import {
	modelCatalogEntry,
	modelCatalogConfig,
} from "@tedix/api-contract/test/model-catalog";
import type { OsBlueprintRequirements } from "@tedix/api-contract/schemas/os-blueprint-requirements";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

// An in-memory, organization-keyed world stands in for the D1 reads, so each
// lookup can only see rows of the organization it is asked about.
const world = vi.hoisted(() => ({
	skills: new Map<string, Record<string, unknown>>(),
	policies: new Map<string, Record<string, unknown>>(),
	tedis: new Map<string, Record<string, unknown>>(),
	profiles: new Map<string, Record<string, unknown>>(),
	// key: `${org}|${owner ?? "-"}|${provider}` → availability
	connections: new Map<string, Record<string, unknown>>(),
	connectionCalls: [] as Record<string, unknown>[],
}));
vi.mock("@tedix/db/queries/cognitive/skill-lookups", () => ({
	getSkillEntryBySlug: async (_db: unknown, org: string, slug: string) =>
		world.skills.get(`${org}|${slug}`) ?? null,
}));
vi.mock("@tedix/db/queries/control-plane/definitions", () => ({
	getPolicyPackBySlugForOrganization: async (
		_db: unknown,
		org: string,
		ref: { scope: string; slug: string },
	) => world.policies.get(`${org}|${ref.scope}|${ref.slug}`) ?? null,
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
		tokenScope: string;
	}) => {
		world.connectionCalls.push(input);
		const tenant = world.connections.get(
			`${input.organizationId}|-|${input.providerId}`,
		);
		const user = input.ownerUserId
			? world.connections.get(
					`${input.organizationId}|${input.ownerUserId}|${input.providerId}`,
				)
			: undefined;
		const found =
			(input.tokenScope !== "user" && tenant) ||
			(input.tokenScope !== "tenant" && user);
		return (
			found || {
				connected: false,
				cause: "no_token",
				reason: `no active ${input.tokenScope} connection satisfies the requested scopes`,
			}
		);
	},
}));

import { resolveOsBlueprintPreflight } from "./os-blueprint-preflight";

const ORG = "org-fictional";
const OTHER_ORG = "org-elsewhere";
const NOW = "2026-10-25T12:00:00.000Z";
const WORKFLOW = "export default async function run() {}";
const SKILL_ID = "skill-digest";
const economy = modelCatalogEntry("azure-openai/sample-economy", {
	tier: "economy",
	reasoning: false,
});
const frontier = modelCatalogEntry("azure-openai/sample-frontier", {
	tier: "frontier",
	reasoning: true,
});
vi.mock("@tedix/db/queries/model-catalog", () => ({
	getPublishedModelCatalog: async () => modelCatalogConfig([economy, frontier]),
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
function definition(
	reqs: OsBlueprintRequirements | null,
	skills?: OsBlueprintDefinition["skills"],
): OsBlueprintDefinition {
	return {
		gadgets: ["board", "inbox"].map((name) => ({ name, manifest: {} })),
		requirements: reqs,
		...(skills ? { skills } : {}),
	} as unknown as OsBlueprintDefinition;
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
		definition: definition(reqs, extra.skills),
		tediId: extra.tediId,
		ownerUserId: extra.ownerUserId,
		now: NOW,
	});
}
function skillReq(slug: string, revision = 2, workflowSha256?: string) {
	return {
		role: "main",
		slug,
		skillId: slug === "digest" ? SKILL_ID : `skill-${slug}`,
		revision,
		...(workflowSha256 ? { workflowSha256 } : {}),
	} as OsBlueprintRequirements["skills"][number];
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
	world.connectionCalls.length = 0;
});

describe("resolveOsBlueprintPreflight", () => {
	it("resolves each skill verdict and blocks instantiation on any failure", async () => {
		world.skills.set(`${ORG}|digest`, {
			id: SKILL_ID,
			revision: 2,
			lifecycleState: "active",
			files: { "scripts/workflow.ts": WORKFLOW },
		});
		world.skills.set(`${ORG}|moved`, { id: "skill-moved", revision: 5 });
		world.skills.set(`${ORG}|archived`, {
			id: "skill-archived",
			revision: 2,
			lifecycleState: "archived",
		});
		world.skills.set(`${ORG}|hijacked`, { id: "skill-other", revision: 2 });
		world.skills.set(`${OTHER_ORG}|absent`, {
			id: "skill-absent",
			revision: 2,
		});
		const digest = await sha256Hex(WORKFLOW);

		const result = await preflight(
			requirements({
				skills: [
					skillReq("digest", 2, digest),
					skillReq("moved"),
					skillReq("archived"),
					skillReq("hijacked"),
					skillReq("absent"),
				],
			}),
		);
		expect(
			result.decisions.map(({ subject, verdict }) => [subject, verdict]),
		).toEqual([
			["main:digest", "allowed"],
			["main:moved", "incompatible"],
			["main:archived", "denied"],
			["main:hijacked", "denied"],
			["main:absent", "missing"],
		]);
		expect(result.decisions[0]!.resolvedPin).toEqual({
			id: SKILL_ID,
			revision: 2,
			digest,
		});
		expect(result.status).toBe("blocked");
		expect(result.instantiateAllowed).toBe(false);
		expect(result.blockingReasons).toHaveLength(4);
		expect(result.configurationReasons).toEqual([]);
		expect(result.consentReasons).toEqual([]);
	});

	it("flags a changed or absent workflow digest as incompatible", async () => {
		world.skills.set(`${ORG}|digest`, {
			id: SKILL_ID,
			revision: 2,
			files: { "scripts/workflow.ts": `${WORKFLOW}\n// edited` },
		});
		const changed = await preflight(
			requirements({ skills: [skillReq("digest", 2, "0".repeat(64))] }),
		);
		expect(changed.decisions[0]!.verdict).toBe("incompatible");
		expect(changed.decisions[0]!.reason).toContain("digest has changed");

		world.skills.set(`${ORG}|digest`, { id: SKILL_ID, revision: 2 });
		const absent = await preflight(
			requirements({ skills: [skillReq("digest", 2, "0".repeat(64))] }),
		);
		expect(absent.decisions[0]!.reason).toContain("carries no files");
	});

	it("resolves policy packs only in the caller's organization", async () => {
		world.policies.set(`${ORG}|organization|ok`, {
			id: "pack-ok",
			version: 1,
			status: "active",
		});
		world.policies.set(`${ORG}|organization|retired`, {
			id: "pack-retired",
			version: 1,
			status: "archived",
		});
		world.policies.set(`${ORG}|organization|newer`, {
			id: "pack-newer",
			version: 2,
			status: "active",
		});
		world.policies.set(`${OTHER_ORG}|organization|theirs`, {
			id: "pack-theirs",
			version: 1,
			status: "active",
		});
		const result = await preflight(
			requirements({
				policies: ["ok", "retired", "newer", "theirs"].map((slug) => ({
					scope: "organization",
					slug,
					version: 1,
				})) as OsBlueprintRequirements["policies"],
			}),
		);
		expect(result.decisions.map(({ verdict }) => verdict)).toEqual([
			"allowed",
			"denied",
			"incompatible",
			"missing",
		]);
		expect(result.status).toBe("blocked");
	});

	it("needs configuration when the steward is missing or inactive, and never borrows another organization's tedi", async () => {
		tedi("tedi-foreign", {
			organizationId: OTHER_ORG,
			slug: "operator",
			runtimeProfileId: "profile-1",
		});
		const reqs = requirements({
			steward: { tediSlug: "operator" },
			runtime: { minTier: "economy" },
		} as Partial<OsBlueprintRequirements>);

		const missing = await preflight(reqs);
		expect(missing.targetTediId).toBeNull();
		expect(
			missing.decisions.map(({ kind, verdict }) => [kind, verdict]),
		).toEqual([
			["assignment", "missing"],
			["model", "missing"],
		]);
		expect(missing.status).toBe("blocked");
		expect(missing.configurationReasons).toHaveLength(1);

		const foreign = await preflight(reqs, { tediId: "tedi-foreign" });
		expect(foreign.decisions[1]).toMatchObject({
			kind: "model",
			verdict: "denied",
			reason: "the selected tedi does not exist in this organization",
		});

		tedi("tedi-paused", {
			organizationId: ORG,
			slug: "paused",
			status: "paused",
		});
		const paused = await preflight(
			requirements({
				steward: { tediSlug: "paused" },
			} as Partial<OsBlueprintRequirements>),
		);
		expect(paused).toMatchObject({
			status: "needs_configuration",
			instantiateAllowed: false,
			targetTediId: "tedi-paused",
		});
		expect(paused.decisions[0]!.verdict).toBe("denied");
	});

	it("installs carried skills and a templated steward only where nothing else holds their names", async () => {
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
		// Another organization's identical skill and steward are invisible here.
		world.skills.set(`${OTHER_ORG}|community-review`, {
			id: "foreign-skill",
			lifecycleState: "active",
			content: flow.content,
			files: flow.files,
		});
		tedi("tedi-foreign", { organizationId: OTHER_ORG, slug: "reviewer" });
		const reqs = requirements({
			steward: { tediSlug: "reviewer", template: { name: "Reviewer" } },
			runtime: { minTier: "balanced", requiresReasoning: true },
		} as Partial<OsBlueprintRequirements>);

		const fresh = await preflight(reqs, { skills: [flow] });
		expect(fresh.status).toBe("ready");
		expect(fresh.targetTediId).toBeNull();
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

		// An exact copy is reused; a changed one blocks instead of being bound.
		world.skills.set(`${ORG}|community-review`, {
			id: "local-copy",
			revision: 1,
			lifecycleState: "draft",
			content: flow.content,
			files: flow.files,
		});
		const reused = await preflight(null, { skills: [flow] });
		expect(reused.status).toBe("ready");
		expect(reused.decisions[0]).toMatchObject({
			verdict: "allowed",
			resolvedPin: { id: "local-copy" },
		});
		world.skills.set(`${ORG}|community-review`, {
			id: "local-copy",
			revision: 2,
			lifecycleState: "active",
			content: "# Someone else's review",
			files: flow.files,
		});
		const changed = await preflight(null, { skills: [flow] });
		expect(changed.status).toBe("blocked");
		expect(changed.decisions[0]!.verdict).toBe("incompatible");
	});

	it("counts a user connection only for its owner and never another organization's connection", async () => {
		world.connections.set(`${ORG}|user-ada|mail`, {
			connected: true,
			cause: "connected",
			reason: "user connection is active",
		});
		world.connections.set(`${OTHER_ORG}|-|mail`, {
			connected: true,
			cause: "connected",
			reason: "tenant connection is active",
		});
		const reqs = requirements({
			connections: [{ providerId: "mail", tokenScope: "either", scopes: [] }],
		} as Partial<OsBlueprintRequirements>);

		const owner = await preflight(reqs, { ownerUserId: "user-ada" });
		expect(owner.decisions[0]!.verdict).toBe("allowed");
		expect(owner.status).toBe("ready");

		const someoneElse = await preflight(reqs, { ownerUserId: "user-grace" });
		expect(someoneElse.decisions[0]!.verdict).toBe("consent_required");

		const nobody = await preflight(reqs);
		expect(nobody.decisions[0]!.verdict).toBe("consent_required");
		expect(world.connectionCalls.at(-1)).toMatchObject({
			organizationId: ORG,
			ownerUserId: null,
		});
	});
});
