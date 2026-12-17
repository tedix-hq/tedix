import { describe, expect, it, vi, beforeEach } from "vite-plus/test";
import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-item-input";
import type { DbClient } from "@tedix/db/client";
import assurance from "./agent-surface-assurance.fixture.json";
import {
	compileFactoryCycle,
	prepareFactoryCycle,
	replayFactoryCycle,
	readFactoryCycle,
	requireFactoryAcceptance,
	requireFactoryAdmission,
} from "./factory-cycle";

vi.mock("@tedix/db/queries/os-workspaces/workspaces", () => ({
	getOsWorkspace: vi.fn(),
}));
vi.mock("@tedix/db/queries/os-workspaces/blueprints", () => ({
	getOsBlueprintRevision: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/work-item-reads", () => ({
	getWorkItemBySourceIntentId: vi.fn(),
}));
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getOsBlueprintRevision } from "@tedix/db/queries/os-workspaces/blueprints";
import { getWorkItemBySourceIntentId } from "@tedix/db/queries/work-items/work-item-reads";

const workspaceId = "e3cfb2ce-cc50-4ca6-a98c-f74b870ffb00";
const revisionId = "53d33350-8cc0-4673-ae19-98fc2f64b897";
const db = {} as DbClient;
const factory = OsBlueprintDefinitionSchema.parse(assurance).factory!;
function request(templateKey = "deliverable", instance = workspaceId) {
	return CreateWorkItemInputSchema.parse({
		title: "Derived on server",
		projectId: workspaceId,
		objectiveId: revisionId,
		factoryCycle: {
			workspaceId: instance,
			blueprintRevisionId: revisionId,
			templateKey,
			cycleKey: "2026-08-28T00:00Z",
			sourceRefs: [{ uri: "git:tedix", revision: "abc123" }],
		},
	});
}
async function compile(template = "deliverable", instance = workspaceId) {
	return compileFactoryCycle({
		request: request(template, instance),
		factory,
		definitionDigest: "definition-a",
	});
}
beforeEach(() => vi.resetAllMocks());

describe("Factory Blueprint v0", () => {
	it("duplicate: identical cycle replays; changed inputs conflict", async () => {
		const proposal = await compile();
		const winner = { metadata: proposal.metadata } as NonNullable<
			Awaited<ReturnType<typeof getWorkItemBySourceIntentId>>
		>;
		vi.mocked(getWorkItemBySourceIntentId).mockResolvedValue(winner);
		expect(await replayFactoryCycle(db, "org", await compile())).toBe(winner);
		const changed = request();
		changed.factoryCycle!.sourceRefs[0]!.revision = "different";
		const conflict = await compileFactoryCycle({
			request: changed,
			factory,
			definitionDigest: "definition-a",
		});
		expect(conflict.sourceIntentId).toBe(proposal.sourceIntentId);
		await expect(replayFactoryCycle(db, "org", conflict)).rejects.toThrow(
			"different inputs",
		);
	});
	it("interruption and rejection cannot exceed retry cap or change acceptance", async () => {
		const metadata = (await compile()).metadata!;
		const cycle = readFactoryCycle(metadata)!;
		const admission = {
			metadata,
			execution: cycle.execution,
			specification: cycle.admissionSpecification,
			attemptCount: 1,
			maxAttempts: 2,
		};
		expect(() => requireFactoryAdmission(admission)).not.toThrow();
		expect(() =>
			requireFactoryAdmission({ ...admission, attemptCount: 2 }),
		).toThrow("retry budget");
		expect(() =>
			requireFactoryAcceptance(metadata, cycle.acceptanceContract),
		).not.toThrow();
		expect(() =>
			requireFactoryAcceptance(metadata, {
				...cycle.acceptanceContract,
				doneLooksLike: "Done when the named outcome is delivered",
			}),
		).toThrow("pinned template");
		expect(() =>
			requireFactoryAdmission({
				...admission,
				specification: { resources: [], budget: null },
			}),
		).toThrow("declared resource");
	});
	it("rejects forged provenance and foreign or changed workspace pins", async () => {
		await expect(
			prepareFactoryCycle(db, "org", {
				...request(),
				metadata: { factoryCycle: {} },
			}),
		).rejects.toThrow("server-derived");
		vi.mocked(getOsWorkspace).mockResolvedValue(undefined);
		await expect(prepareFactoryCycle(db, "org", request())).rejects.toThrow(
			"not found",
		);
		expect(getOsWorkspace).toHaveBeenCalledWith(db, {
			organizationId: "org",
			workspaceId,
		});
		vi.mocked(getOsWorkspace).mockResolvedValue({
			status: "active",
			sourceBlueprintRevisionId: "other",
		} as Awaited<ReturnType<typeof getOsWorkspace>>);
		await expect(prepareFactoryCycle(db, "org", request())).rejects.toThrow(
			"revision changed",
		);
		expect(getOsBlueprintRevision).not.toHaveBeenCalled();
	});
});
