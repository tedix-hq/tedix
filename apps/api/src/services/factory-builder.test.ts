import { CreateFactoryInputSchema } from "@tedix/api-contract/schemas/factories";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { validateSkillSchedulePolicy } from "@tedix/api-contract/utils/skill-schedule";
import type { FactoryBuildState } from "@tedix/db/queries/factories/build-state";
import { describe, expect, it } from "vite-plus/test";
import { buildFactory } from "./factory-builder";
import type { FactoryStore } from "./factory-store";

const OWNER = "8d0f3a52-1c7e-4e55-9a0d-5c1f0b6f2a11";
const DOC_ID = "44444444-4444-4444-8444-444444444444";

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
			files: Record<string, string>;
		}
	>();
	const schedules = new Map<string, { cron: string; nextFireAt: string }>();
	const intents = new Map<string, string>();
	const workspaceLinks = new Set<string>();
	const skillLinks = new Map<string, string>();
	const outputs = [{ id: DOC_ID, title: "Weekly notes", kind: "document" }];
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
		async workspaceExists() {
			return true;
		},
		async linkWorkspaceProject({ workspaceId, projectId }) {
			const key = `${workspaceId}:${projectId}`;
			if (workspaceLinks.has(key)) return { created: false };
			writes.push("workspace");
			workspaceLinks.add(key);
			return { created: true };
		},
		async linkWorkspaceSkill({ workspaceId, skillId, name }) {
			const key = `${workspaceId}:${skillId}`;
			if (skillLinks.has(key)) return { created: false };
			writes.push("workspace_skill");
			skillLinks.set(key, name);
			return { created: true };
		},
		async findOutputById(outputId) {
			return outputs.find((row) => row.id === outputId) ?? null;
		},
		async findOutputByTitle(params) {
			return (
				outputs.find(
					(row) =>
						row.title.toLowerCase() === params.title.toLowerCase() &&
						row.kind === params.kind,
				) ?? null
			);
		},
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
				files: params.files,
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
	return { store, writes, skills, projects, workspaceLinks, skillLinks };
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
			nextFireAt: "2026-10-16T05:17:00.000Z",
			ownerTediId: OWNER,
			ownerTediName: "Nova",
			warnings: [],
		});
		expect(first.steps.map((step) => [step.resource, step.action])).toEqual([
			["objective", "created"],
			["project", "created"],
			["health_work_item", "created"],
			["skill", "created"],
			["schedule", "activated"],
		]);
		expect(writes).toEqual([
			"objective",
			"project",
			"health",
			"skill",
			"activate",
			"bind",
		]);
		const binding = [...projects.values()][0]!.metadata.factory as Record<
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
		expect(second.steps.every((step) => step.action === "reused")).toBe(true);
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

	it("leaves an agent's lane a draft and names the proof step", async () => {
		const { store, writes } = memoryStore(false);
		const result = await buildFactory(store, input({ slug: "docs-lane" }));
		expect(writes).not.toContain("activate");
		expect(result).toMatchObject({
			skillLifecycleState: "draft",
			nextFireAt: null,
		});
		expect(result.nextActions[0]).toContain("probe: true");
		expect(result.nextActions[1]).toContain("improve_skills");
	});

	it("builds the factory as a draft when the eval gate refuses activation", async () => {
		const { store, writes } = memoryStore(true);
		store.activateLaneSkill = async () => {
			writes.push("activate");
			return {
				lifecycleState: "draft",
				nextFireAt: null,
				refused:
					"Promotion into differentiation requires a recorded passing certification eval for this skill revision",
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
		expect(result.warnings.join(" ")).toContain(
			"stays a draft without a schedule",
		);
		expect(result.nextActions[0]).toContain("probe: true");
	});
});
