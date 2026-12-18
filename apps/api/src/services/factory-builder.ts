/**
 * `create_factory` orchestration: goal in, operating factory out.
 *
 * Each part is looked up before it is created, so a re-run with the same slug
 * creates nothing and returns the same ids. A partial failure leaves the parts
 * already written; re-running completes the rest. D1 offers no transaction
 * across these writes, and each one reuses its domain's own create path.
 */

import type {
	CreateFactoryInput,
	CreateFactoryResult,
	FactoryCadence,
} from "@tedix/api-contract/schemas/factories";
import type { WorkspaceSkillRunsAt } from "@tedix/api-contract/schemas/os-workspace-schedules";
import {
	type FactoryBinding,
	factoryBindingMetadata,
	factoryHealthIntentId,
	readFactoryBinding,
} from "@tedix/db/queries/factories/binding";
import { FactoryBuildError } from "./factory-build-error";
import { factoryTitle, renderFactoryLane } from "./factory-lane-template";
import { resolveFactoryOwner } from "./factory-owner";
import { type FactoryStore, resolveFactoryOutput } from "./factory-store";
import { readRunsAt } from "./workspace-schedules";

const MAX_SLUG = 36;

/** Kebab-case slug, at most 36 characters. */
function factorySlugFrom(text: string): string {
	return text
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, MAX_SLUG)
		.replace(/-+$/g, "");
}

/** "Keep the docs accurate against the code." → "Keep the docs accurate". */
function factoryNameFromGoal(goal: string): string {
	const words = goal
		.replace(/[^\p{L}\p{N}\s-]/gu, " ")
		.split(/\s+/)
		.filter(Boolean)
		.slice(0, 4)
		.join(" ");
	const name = words.slice(0, 60).trim() || "Factory";
	return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * Flag goal wording the chosen options do not cover, naming the option that
 * does. The build never changes because of the goal's wording.
 */
function factoryGoalLimits(
	goal: string,
	options: { cadence: FactoryCadence; output: string | null } = {
		cadence: "daily",
		output: null,
	},
): string[] {
	const notes: string[] = [];
	if (/\bevery\s+\d+\s+minutes?\b|\bper\s+minute\b/i.test(goal)) {
		notes.push(
			'Factories run at most hourly: cadence "hourly" (CLI --cadence hourly). A job that runs every few minutes needs its own scheduled skill.',
		);
	} else if (
		options.cadence !== "hourly" &&
		/\b(?:hourly|every\s+(?:\d+\s+)?hours?|per\s+hour)\b/i.test(goal)
	) {
		notes.push(
			`The goal asks for an hourly run, but cadence is "${options.cadence}". Pass cadence: "hourly" (CLI --cadence hourly), and everyHours (CLI --every-hours) for every N hours.`,
		);
	}
	if (
		!options.output &&
		/\b(?:write|update|append|publish|add)\b[^.!?\n]{0,120}\b(?:into|to|in)\s+(?:(?:a|an|the|my|our|your|shared)\s+)*(?:doc|document|Output|sheet|spreadsheet|page|Notion)\b/i.test(
			goal,
		)
	) {
		notes.push(
			'The goal names a document, but no output was given, so runs only file Work proposals and a scorecard. Pass output: "<Output id or title>" (CLI --output) to write each run\'s summary into a Tedix document or sheet.',
		);
	}
	if (/\bNotion\b/i.test(goal)) {
		notes.push(
			"The report lane writes only Tedix document and sheet Outputs, not Notion pages.",
		);
	}
	return notes;
}

function localFactoryCron(runsAt: WorkspaceSkillRunsAt): string {
	let formatter: Intl.DateTimeFormat;
	try {
		formatter = new Intl.DateTimeFormat("en-GB", {
			timeZone: runsAt.timeZone,
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		});
	} catch {
		throw new FactoryBuildError(
			"BAD_REQUEST",
			"runsAt.timeZone must be an IANA time zone",
		);
	}
	const offsets = new Set<number>();
	const year = new Date().getUTCFullYear();
	for (let month = 0; month < 24; month++) {
		const at = new Date(Date.UTC(year, month, 15, 12));
		const parts = formatter.formatToParts(at);
		const part = (type: string) =>
			Number(parts.find((p) => p.type === type)?.value);
		offsets.add(part("hour") * 60 + part("minute") - 12 * 60);
	}
	const minutes = new Set<number>();
	const hours = new Set<number>();
	for (const time of runsAt.times) {
		const hour = Number(time.slice(0, 2));
		const minute = Number(time.slice(3));
		for (const offset of offsets) {
			const utc = (((hour * 60 + minute - offset) % 1440) + 1440) % 1440;
			minutes.add(utc % 60);
			hours.add(Math.floor(utc / 60));
		}
	}
	const field = (values: Set<number>) =>
		[...values].sort((a, b) => a - b).join(",");
	return `${field(minutes)} ${field(hours)} * * *`;
}

function fnv1a(text: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash >>> 0;
}

/**
 * A daily cron derived from the slug, so factories spread across the day
 * instead of all firing at :00. Minutes :00 and :30 are avoided because every
 * hand-written schedule lands there.
 */
function staggeredFactoryCron(
	slug: string,
	cadence: FactoryCadence,
	everyHours = 1,
): string {
	const hash = fnv1a(slug);
	let minute = hash % 60;
	if (minute % 30 === 0) minute += 7;
	const hour = (hash >>> 8) % 24;
	if (cadence === "hourly") {
		if (everyHours <= 1) return `${minute} * * * *`;
		const hours: number[] = [];
		for (let at = hour % everyHours; at < 24; at += everyHours) hours.push(at);
		return `${minute} ${hours.join(",")} * * *`;
	}
	if (cadence === "twice_daily") {
		const hours = [hour, (hour + 12) % 24].sort((a, b) => a - b);
		return `${minute} ${hours.join(",")} * * *`;
	}
	return `${minute} ${hour} * * *`;
}

function nextActions(params: {
	slug: string;
	skillId: string | null;
	lifecycleState: string | null;
	dryRun: boolean;
}): string[] {
	const check = `Check it daily: inspect_factory_health({ factory: "${params.slug}" }) or \`tedix factory status ${params.slug}\`.`;
	if (params.dryRun) {
		return [
			"Re-run without dryRun (CLI: without --dry-run) to create the missing parts.",
			check,
		];
	}
	const probe = `run_skill_workflow({ slug: "${params.slug}", params: { probe: true } })`;
	if (params.lifecycleState === "draft") {
		return [
			`Prove the lane: ${probe}. A probe reads the project's Work and writes nothing.`,
			`Then a signed-in human activates it, which creates the schedule: improve_skills({ id: "${params.skillId ?? "<skill id>"}", lifecycleState: "active", force: true }), or re-run create_factory as that human.`,
			check,
		];
	}
	return [`Prove the lane now: ${probe}.`, check];
}

export async function buildFactory(
	store: FactoryStore,
	input: CreateFactoryInput,
): Promise<CreateFactoryResult> {
	const name = input.name ?? factoryNameFromGoal(input.goal);
	const slug = input.slug ?? factorySlugFrom(name);
	if (slug.length < 2) {
		throw new FactoryBuildError(
			"BAD_REQUEST",
			"Could not derive a slug from the name; pass slug explicitly.",
		);
	}
	const projectKey = input.projectKey ?? slug.toUpperCase();
	if (input.everyHours !== undefined && input.cadence !== "hourly") {
		throw new FactoryBuildError(
			"BAD_REQUEST",
			'everyHours needs cadence "hourly".',
		);
	}
	if (input.outputKind && !input.output) {
		throw new FactoryBuildError(
			"BAD_REQUEST",
			"outputKind needs output (an Output id or title).",
		);
	}
	const everyHours =
		input.cadence === "hourly" ? (input.everyHours ?? 1) : null;
	const owner = resolveFactoryOwner(
		input.ownerTedi,
		await store.listOwnerCandidates(),
		store.callerTediId,
	);
	const workspaceId = input.workspaceId ?? null;
	if (workspaceId && !(await store.workspaceExists(workspaceId))) {
		throw new FactoryBuildError(
			"BAD_REQUEST",
			`Workspace ${workspaceId} is not in this organization.`,
		);
	}

	const state = await store.load({ slug, projectKey });
	const bound = state.project
		? readFactoryBinding(state.project.metadata)
		: null;
	const warnings = factoryGoalLimits(input.goal, {
		cadence: input.cadence,
		output: input.output ?? null,
	});
	// The lane renders its Output once; an existing lane keeps its binding.
	let output: FactoryBinding["output"] = state.skill
		? (bound?.output ?? null)
		: null;
	let outputStep: CreateFactoryResult["steps"][number] | null = null;
	if (input.output && state.skill) {
		const wanted = input.output.toLowerCase();
		if (
			output?.id !== input.output &&
			output?.title?.toLowerCase() !== wanted
		) {
			warnings.push(
				"The lane already exists, so its output and cadence stay as built. Archive the factory and create it again to change them.",
			);
		}
	} else if (input.output) {
		const resolved = await resolveFactoryOutput(store, {
			ref: input.output,
			kind: input.outputKind ?? "document",
			workspaceId: workspaceId ?? bound?.workspaceId ?? null,
		});
		output = resolved.output;
		outputStep = resolved.step;
	}
	if (bound && bound.slug !== slug) {
		throw new FactoryBuildError(
			"CONFLICT",
			`Project ${state.project?.key} already belongs to factory "${bound.slug}".`,
		);
	}
	const cron =
		state.schedule?.cron ??
		(input.runsAt
			? localFactoryCron(input.runsAt)
			: staggeredFactoryCron(slug, input.cadence, everyHours ?? 1));
	const steps: CreateFactoryResult["steps"] = [];
	const dryRun = input.dryRun;
	let wrote = false;

	// Objective — reuse the project's, else the binding's, else create one.
	let objectiveId = state.project?.objectiveId ?? bound?.objectiveId ?? null;
	if (objectiveId) {
		steps.push({ resource: "objective", action: "reused", id: objectiveId });
	} else if (dryRun) {
		steps.push({ resource: "objective", action: "would_create", id: null });
	} else {
		objectiveId = await store.createObjective({
			ownerTediId: owner.id,
			title: factoryTitle(name),
			goal: input.goal,
		});
		wrote = true;
		steps.push({ resource: "objective", action: "created", id: objectiveId });
	}

	const binding = (patch: Partial<FactoryBinding>): FactoryBinding => ({
		slug,
		name,
		skillId: bound?.skillId ?? null,
		objectiveId,
		healthWorkItemId: bound?.healthWorkItemId ?? null,
		workspaceId: workspaceId ?? bound?.workspaceId ?? null,
		template: input.template,
		cadence: input.cadence,
		everyHours,
		maxProposals: input.maxProposals,
		output,
		...(bound?.resourceIds ? { resourceIds: bound.resourceIds } : {}),
		...patch,
	});

	// Project — reuse the bound one, link one with the key, or create it.
	let projectId = state.project?.id ?? null;
	if (state.project) {
		steps.push({
			resource: "project",
			action: bound ? "reused" : "linked",
			id: state.project.id,
		});
	} else if (dryRun) {
		steps.push({ resource: "project", action: "would_create", id: null });
	} else {
		const created = await store.createProject({
			key: projectKey,
			name: factoryTitle(name),
			goal: input.goal,
			ownerTediId: owner.id,
			objectiveId: objectiveId!,
			metadata: { factory: factoryBindingMetadata(binding({})) },
		});
		projectId = created.id;
		wrote = true;
		steps.push({ resource: "project", action: "created", id: projectId });
	}

	// Workspace link — the project shows in the Workspace's Work view.
	const linkedWorkspaceId = workspaceId ?? bound?.workspaceId ?? null;
	if (linkedWorkspaceId && dryRun) {
		steps.push({
			resource: "workspace",
			action: "would_create",
			id: linkedWorkspaceId,
		});
	} else if (linkedWorkspaceId && projectId) {
		const link = await store.linkWorkspaceProject({
			workspaceId: linkedWorkspaceId,
			projectId,
		});
		if (link.created) wrote = true;
		steps.push({
			resource: "workspace",
			action: link.created ? "linked" : "reused",
			id: linkedWorkspaceId,
		});
	}

	// Standing health Work Item, keyed by the slug.
	let healthWorkItemId = state.healthWorkItemId;
	if (healthWorkItemId) {
		steps.push({
			resource: "health_work_item",
			action: "reused",
			id: healthWorkItemId,
		});
	} else if (dryRun) {
		steps.push({
			resource: "health_work_item",
			action: "would_create",
			id: null,
		});
	} else {
		healthWorkItemId = await store.createHealthItem({
			title: `${factoryTitle(name)} health`,
			description: `Standing health item for the ${factoryTitle(name)}. Each run posts its scorecard here.\n\nGoal: ${input.goal}`,
			projectId: projectId!,
			objectiveId: objectiveId!,
			ownerTediId: owner.id,
			sourceIntentId: factoryHealthIntentId(slug),
			slug,
		});
		wrote = true;
		steps.push({
			resource: "health_work_item",
			action: "created",
			id: healthWorkItemId,
		});
	}

	// Lane skill from the template. An existing lane is never re-rendered.
	let skillId = state.skill?.id ?? null;
	let lifecycleState = state.skill?.lifecycleState ?? null;
	if (state.skill) {
		steps.push({
			resource: "skill",
			action: bound?.skillId === state.skill.id ? "reused" : "linked",
			id: state.skill.id,
			...(state.skill.tediId && state.skill.tediId !== owner.id
				? { note: `owned by tedi ${state.skill.tediId}, not ${owner.id}` }
				: {}),
		});
	} else if (dryRun) {
		steps.push({ resource: "skill", action: "would_create", id: null });
	} else {
		const lane = renderFactoryLane(input.template, {
			slug,
			name,
			goal: input.goal,
			cron,
			ownerTediId: owner.id,
			projectId: projectId!,
			objectiveId: objectiveId!,
			healthWorkItemId: healthWorkItemId!,
			workspaceId,
			maxProposals: input.maxProposals,
			cadence: input.cadence,
			runsAt: input.runsAt,
			output,
		});
		const created = await store.createLaneSkill({
			...lane,
			slug,
			ownerTediId: owner.id,
		});
		skillId = created.id;
		lifecycleState = created.lifecycleState;
		wrote = true;
		steps.push({ resource: "skill", action: "created", id: skillId });
	}

	if (outputStep) steps.push(outputStep);

	// Scheduled-skill link — the lane shows under "Skills and schedules".
	if (linkedWorkspaceId && skillId && !dryRun) {
		const link = await store.linkWorkspaceSkill({
			workspaceId: linkedWorkspaceId,
			skillId,
			name: factoryTitle(name),
			runsAt: state.skill
				? (readRunsAt({}, state.skill.content) ?? undefined)
				: input.runsAt,
		});
		if (link.created || link.updated) wrote = true;
		steps.push({
			resource: "workspace",
			action: link.created || link.updated ? "linked" : "reused",
			id: linkedWorkspaceId,
			note: "lane skill listed under Skills and schedules",
		});
	}

	// Schedule — exists once the lane is active.
	let nextFireAt = state.schedule?.nextFireAt ?? null;
	if (state.schedule) {
		steps.push({ resource: "schedule", action: "reused", id: skillId });
	} else if (dryRun) {
		steps.push({
			resource: "schedule",
			action: "would_create",
			id: null,
			note: store.canActivate
				? `active, cron ${cron}`
				: "stays a draft until a proof run and a human activation",
		});
	} else if (skillId && lifecycleState === "draft" && store.canActivate) {
		const activated = await store.activateLaneSkill(skillId);
		lifecycleState = activated.lifecycleState;
		nextFireAt = activated.nextFireAt;
		if (activated.refused) {
			// Everything else is built; only the schedule waits. Failing the whole
			// call here left chat saying the factory could not be created.
			warnings.push(
				`The lane stays a draft without a schedule: ${activated.refused}. A passing certification run of this revision activates it.`,
			);
		} else {
			wrote = true;
			steps.push({
				resource: "schedule",
				action: "activated",
				id: skillId,
				note: `cron ${cron}`,
			});
		}
	}

	// Record the binding once every id is known.
	if (!dryRun && projectId) {
		const desired = binding({ skillId, healthWorkItemId });
		const current = bound;
		const same =
			current &&
			current.skillId === desired.skillId &&
			current.healthWorkItemId === desired.healthWorkItemId &&
			current.objectiveId === desired.objectiveId &&
			current.workspaceId === desired.workspaceId &&
			JSON.stringify(current.output) === JSON.stringify(desired.output);
		if (!same) {
			await store.bindProject({
				projectId,
				metadata: { factory: factoryBindingMetadata(desired) },
				objectiveId:
					state.project && !state.project.objectiveId ? objectiveId : null,
			});
			wrote = true;
		}
	}

	return {
		slug,
		name,
		dryRun,
		status: dryRun ? "planned" : wrote ? "created" : "unchanged",
		ownerTediId: owner.id,
		ownerTediName: owner.name,
		projectId,
		projectKey: state.project?.key ?? projectKey,
		objectiveId,
		healthWorkItemId,
		skillId,
		skillSlug: state.skill?.slug ?? slug,
		skillLifecycleState: lifecycleState,
		workspaceId: workspaceId ?? bound?.workspaceId ?? null,
		output: output
			? {
					id: output.id,
					title: output.title,
					kind: output.kind === "sheet" ? "sheet" : "document",
				}
			: null,
		cron,
		nextFireAt,
		steps,
		warnings,
		nextActions: nextActions({ slug, skillId, lifecycleState, dryRun }),
	};
}
