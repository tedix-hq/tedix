import { CreateFactoryInputSchema } from "@tedix/api-contract/schemas/factories";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { validateSkillSchedulePolicy } from "@tedix/api-contract/utils/skill-schedule";
import type { FactoryBuildState } from "@tedix/db/queries/factories/build-state";
import { describe, expect, it } from "vite-plus/test";
import { buildFactory } from "./factory-builder";
import type { FactoryStore } from "./factory-store";

const OWNER = "8d0f3a52-1c7e-4e55-9a0d-5c1f0b6f2a11";

function memoryStore(canActivate: boolean) {
	const writes: string[] = [];
	let seq = 0;
	const id = (kind: string) => `${kind}-${++seq}`;
	const projects = new Map<
		string,
		{
			id: string;
			key: string;
			objectiveId: string | null;
			metadata: Record<string, JsonValue>;
		}
	>();
	const skills = new Map<
		string,
		{
			id: string;
			slug: string;
			lifecycleState: string;
			content: string;
		}
	>();
	const schedules = new Map<string, { cron: string; nextFireAt: string }>();
	const intents = new Map<string, string>();
	async function unexpectedLookup(): Promise<never> {
		throw new Error("No workspace or output requested");
	}
	const store: FactoryStore = {
		canActivate,
		async load({ slug, projectKey }): Promise<FactoryBuildState> {
			const project =
				[...projects.values()].find(
					(row) =>
						(row.metadata.factory as { slug?: string } | undefined)?.slug ===
						slug,
				) ?? [...projects.values()].find((row) => row.key === projectKey);
			const skill = [...skills.values()].find((row) => row.slug === slug);
			const schedule = skill ? schedules.get(skill.id) : undefined;
			return {
				skill: skill
					? {
							id: skill.id,
							slug: skill.slug,
							title: skill.slug,
							tediId: OWNER,
							lifecycleState: skill.lifecycleState,
							revision: 1,
							content: skill.content,
						}
					: null,
				schedule: schedule ? { ...schedule, enabled: true } : null,
				project: project
					? ({
							...project,
							orgId: "org",
							name: project.key,
							description: null,
							status: "active",
							leadTediId: OWNER,
							ownerUserId: null,
							targetDate: null,
							createdAt: "2026-10-15",
							updatedAt: null,
							archivedAt: null,
						} as FactoryBuildState["project"])
					: null,
				healthWorkItemId: intents.get(`factory:${slug}:health`) ?? null,
			};
		},
		callerTediId: null,
		async listOwnerCandidates() {
			return [
				{
					id: OWNER,
					slug: "nova",
					name: "nova",
					displayName: "Nova",
					createdAt: "2026-01-01 00:00:00",
					operator: true,
				},
			];
		},
		workspaceExists: unexpectedLookup,
		linkWorkspaceProject: unexpectedLookup,
		linkWorkspaceSkill: unexpectedLookup,
		findOutputById: unexpectedLookup,
		findOutputByTitle: unexpectedLookup,
		async createObjective() {
			writes.push("objective");
			return id("objective");
		},
		async createProject(params) {
			writes.push("project");
			const row = {
				id: id("project"),
				key: params.key,
				objectiveId: params.objectiveId,
				metadata: params.metadata,
			};
			projects.set(row.id, row);
			return row;
		},
		async bindProject(params) {
			writes.push("bind");
			const row = projects.get(params.projectId)!;
			row.metadata = { ...row.metadata, ...params.metadata };
		},
		async createHealthItem(params) {
			writes.push("health");
			const itemId = id("work");
			intents.set(params.sourceIntentId, itemId);
			return itemId;
		},
		async createLaneSkill(params) {
			writes.push("skill");
			const row = {
				id: id("skill"),
				slug: params.slug,
				lifecycleState: "draft",
				content: params.content,
			};
			skills.set(row.id, row);
			return { id: row.id, lifecycleState: row.lifecycleState };
		},
		async activateLaneSkill(skillId) {
			writes.push("activate");
			const skill = skills.get(skillId)!;
			skill.lifecycleState = "active";
			const { schedule } = validateSkillSchedulePolicy(skill.content);
			schedules.set(skillId, {
				cron: schedule!.cron,
				nextFireAt: "2026-10-16T05:17:00.000Z",
			});
			return {
				lifecycleState: "active",
				nextFireAt: "2026-10-16T05:17:00.000Z",
			};
		},
	};
	return { store, writes, projects };
}

const input = (extra: Record<string, unknown> = {}) =>
	CreateFactoryInputSchema.parse({
		goal: "Keep the public docs accurate against the shipped code.",
		ownerTedi: "Nova",
		...extra,
	});

describe("buildFactory", () => {
	it("creates every part once and is a no-op on the second call", async () => {
		const { store, writes, projects } = memoryStore(true);

		const first = await buildFactory(store, input({ name: "Docs accuracy" }));
		expect(first).toMatchObject({
			slug: "docs-accuracy",
			status: "created",
			projectKey: "DOCS-ACCURACY",
			skillLifecycleState: "active",
			nextFireAt: expect.any(String),
			ownerTediId: OWNER,
		});
		expect(writes.sort()).toEqual([
			"activate",
			"bind",
			"health",
			"objective",
			"project",
			"skill",
		]);
		const binding = projects.get(first.projectId!)!.metadata.factory as Record<
			string,
			unknown
		>;
		expect(binding).toMatchObject({
			slug: "docs-accuracy",
			skillId: first.skillId,
			healthWorkItemId: first.healthWorkItemId,
			objectiveId: first.objectiveId,
		});

		binding.resourceIds = { docsSite: "site" };
		writes.length = 0;
		const second = await buildFactory(store, input({ name: "Docs accuracy" }));
		expect(writes).toEqual([]);
		expect(second.status).toBe("unchanged");
		for (const key of [
			"projectId",
			"objectiveId",
			"healthWorkItemId",
			"skillId",
			"cron",
			"nextFireAt",
		] as const) {
			expect(second[key]).toBe(first[key]);
		}
	});

	it("never attempts activation for an agent without permission", async () => {
		const { store, writes } = memoryStore(false);
		const result = await buildFactory(store, input({ slug: "docs-lane" }));
		expect(writes).not.toContain("activate");
		expect(result).toMatchObject({
			skillLifecycleState: "draft",
			nextFireAt: null,
		});
	});

	it("builds the factory as a draft when the eval gate refuses activation", async () => {
		const { store, writes } = memoryStore(true);
		const reason = "Missing certification";
		store.activateLaneSkill = async () => {
			writes.push("activate");
			return {
				lifecycleState: "draft",
				nextFireAt: null,
				refused: reason,
			};
		};
		const result = await buildFactory(store, input({ slug: "docs-lane" }));
		expect(writes).toContain("activate");
		expect(result).toMatchObject({
			status: "created",
			skillLifecycleState: "draft",
			nextFireAt: null,
		});
		expect(result.skillId).toBeTruthy();
		expect(result.steps.some((step) => step.action === "activated")).toBe(
			false,
		);
		expect(result.warnings).toContainEqual(expect.stringContaining(reason));
	});
});
