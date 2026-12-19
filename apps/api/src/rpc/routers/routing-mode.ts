/**
 * Routing mode: Adaptive (default), Quality or Economy, set per organization
 * and pinned per project or Work Item by organization owners. `chooseTool`
 * (agent-turn-triage) resolves it for each pick and records the pick here;
 * the nightly retune resolves it through `resolve` and chooses with
 * `pickByRoutingMode` from `@tedix/api-contract/utils/routing-mode`.
 */
import { implement } from "@orpc/server";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { RoutingDecisionRow } from "@tedix/db/schema/routing-mode";
import { routingModeContract } from "@tedix/api-contract/contracts/routing-mode";
import type {
	GetRoutingModeResult,
	ResolvedRoutingMode,
	RoutingKindOutcome,
	RoutingMode,
	RoutingOutcomeWindow,
} from "@tedix/api-contract/schemas/routing-mode";
import type {
	RoutingProfileState,
	RoutingProfileTarget,
} from "@tedix/api-contract/schemas/routing-profile";
import {
	applyRoutingProfilePatch,
	DEFAULT_ROUTING_PROFILE,
	readStoredRoutingProfilePatch,
} from "@tedix/api-contract/utils/routing-profile";
import { resolveRoutingMode } from "@tedix/api-contract/utils/routing-mode";
import {
	explainRoutingDecision,
	policyRevisionAt,
	type PolicyRevisionRow,
} from "@tedix/api-contract/utils/routing-diagnostic";
import { coreDb, isD1CoreStore } from "@tedix/db/core-store/scope";
import {
	getMemberByCanonicalUserId,
	getMemberByUserId,
} from "@tedix/db/queries/member-reads";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import { listRunnerPolicyRevisionsInEffect } from "@tedix/db/queries/runner-policy";
import {
	deleteRoutingModeSetting,
	listRecentRoutingDecisions,
	listRoutingDecisionAttempts,
	listRoutingHistory,
	listRoutingModeSettings,
	readRoutingProfileLayers,
	routingProfileScopes,
	saveRoutingProfile,
	readRoutingModeScopes,
	upsertRoutingModeSetting,
} from "@tedix/db/queries/routing-mode";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import {
	summarizeWorkAttemptOutcomes,
	type WorkAttemptOutcomeSummaryRow,
} from "@tedix/db/queries/work-items/attempt-outcomes";
import {
	summarizeRoutingWindowOutcomes,
	type RoutingWindowCounts,
} from "@tedix/db/queries/work-items/routing-outcome-summaries";
import { summarizeTaskLabels } from "@tedix/db/queries/work-items/task-label-report";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { requireOrgId } from "../org-scope";
import { ROUTING_MODE_AUDIT } from "../settings-audit";

const os = implement(routingModeContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(ROUTING_MODE_AUDIT));

function memberDb(context: BaseContext) {
	return !isD1CoreStore(context.env) || context.env.DB
		? coreDb(context.env)
		: context.db;
}

async function isOwner(context: BaseContext, organizationId: string) {
	if (
		context.authType !== "user" ||
		!context.user?.sub ||
		context.ownerHostSessionId ||
		context.externalAgentPrincipalId ||
		context.externalAgentSessionId ||
		context.externalAgentClientRecordId
	)
		return false;
	const member = context.userId
		? await getMemberByCanonicalUserId(
				memberDb(context),
				organizationId,
				context.userId,
			)
		: await getMemberByUserId(
				memberDb(context),
				organizationId,
				context.user.sub,
			);
	return member?.status === "active" && member.role === "owner";
}

/**
 * The mode for a Work Item (with its project) or a project in this
 * organization, with the stored Work's title, priority and risk.
 */
export async function resolveRoutingModeFor(
	db: BaseContext["db"],
	params: {
		organizationId: string;
		workItemId?: string;
		projectId?: string;
		defaultOnSettingsError?: boolean;
	},
): Promise<
	ResolvedRoutingMode & {
		workTitle: string | null;
		workVersion: number | null;
		workLabels: { priority: string; risk: string } | null;
		/** Whether the Work is a check of other Work; null without Work. */
		workIsCheck: boolean | null;
		profileProjectId: string | null;
		profileOwnerId: string | null;
	}
> {
	const item = params.workItemId
		? await getWorkItemById(db, params.workItemId, params.organizationId)
		: null;
	const projectId = item?.projectId ?? params.projectId ?? null;
	const rows = await readRoutingModeScopes(db, {
		organizationId: params.organizationId,
		projectId,
		workItemId: item?.id ?? null,
	}).catch((error: unknown) => {
		if (!params.defaultOnSettingsError) throw error;
		return [];
	});
	const find = (scope: string, id: string | null) =>
		id
			? rows.find((row) => row.scope === scope && row.scopeId === id)
			: undefined;
	const organization = find("organization", params.organizationId);
	return {
		...resolveRoutingMode({
			organization: organization
				? {
						mode: organization.mode,
						economySuccessFloor: organization.economySuccessFloor,
					}
				: undefined,
			project: find("project", projectId)?.mode,
			workItem: find("work_item", item?.id ?? null)?.mode,
		}),
		profileProjectId: projectId,
		profileOwnerId:
			item?.accountableOwnerType === "user" ? item.accountableOwnerId : null,
		workTitle: item?.title?.slice(0, 200) ?? null,
		workVersion: item?.version ?? null,
		workLabels: item ? { priority: item.priority, risk: item.riskLevel } : null,
		workIsCheck: item ? item.metadata?.reviewStep === "check" : null,
	};
}

const DAY = 86_400_000;

function kindWeek(
	row: WorkAttemptOutcomeSummaryRow | undefined,
): RoutingKindOutcome["thisWeek"] {
	return {
		attempts: row?.attempts ?? 0,
		verifiedRate: row ? row.verified / row.attempts : null,
		costPerSuccessUsd:
			row?.costPerSuccessMicros == null
				? null
				: row.costPerSuccessMicros / 1_000_000,
		roundsPerSuccess: row?.roundsPerSuccess ?? null,
		timePerSuccessMs: row?.timePerSuccessMs ?? null,
		personAskRate: row ? row.personAsks : null,
	};
}

/** This week against the week before, per kind of Work and tool, model and effort. */
async function outcomesByKind(
	context: BaseContext,
	organizationId: string,
	now: number,
): Promise<RoutingKindOutcome[]> {
	const viewerUserId =
		context.authType === "user" ? context.user?.sub : undefined;
	const week = (from: number, to: number) =>
		summarizeWorkAttemptOutcomes(context.db, {
			orgId: organizationId,
			viewerUserId,
			since: new Date(from).toISOString(),
			until: new Date(to).toISOString(),
			limit: 200,
		});
	const [current, previous] = await Promise.all([
		week(now - 7 * DAY, now),
		week(now - 14 * DAY, now - 7 * DAY),
	]);
	const key = (row: WorkAttemptOutcomeSummaryRow) =>
		JSON.stringify([row.workKind, row.tool, row.model, row.effort]);
	const before = new Map(previous.rows.map((row) => [key(row), row]));
	const seen = new Set<string>();
	const rows: RoutingKindOutcome[] = [];
	for (const row of [...current.rows, ...previous.rows]) {
		const id = key(row);
		if (seen.has(id)) continue;
		seen.add(id);
		const thisWeek = current.rows.find((other) => key(other) === id);
		rows.push({
			workKind: row.workKind,
			tool: row.tool,
			model: row.model,
			effort: row.effort,
			thisWeek: kindWeek(thisWeek),
			previousWeek: kindWeek(before.get(id)),
		});
	}
	return rows
		.toSorted(
			(a, b) =>
				a.workKind.localeCompare(b.workKind) ||
				b.thisWeek.attempts +
					b.previousWeek.attempts -
					(a.thisWeek.attempts + a.previousWeek.attempts),
		)
		.slice(0, 40);
}

async function outcomes(
	context: BaseContext,
	organizationId: string,
	includeTaskLabels: boolean,
): Promise<GetRoutingModeResult["outcomes"]> {
	const now = Date.now();
	const viewerUserId =
		context.authType === "user" ? context.user?.sub : undefined;
	const [groups, byKind, taskLabels] = await Promise.all([
		summarizeRoutingWindowOutcomes(context.db, {
			orgId: organizationId,
			viewerUserId,
			now,
		}),
		outcomesByKind(context, organizationId, now),
		includeTaskLabels
			? summarizeTaskLabels(context.db, {
					orgId: organizationId,
					viewerUserId,
					now,
				})
			: undefined,
	]);
	// Spend per landed item, averaged over the groups whose spend is known.
	const costPerLanded = (rows: RoutingWindowCounts[]) => {
		let landed = 0;
		let micros = 0;
		for (const row of rows)
			if (row.costMicros !== null && row.landedItems > 0) {
				landed += row.landedItems;
				micros += row.costMicros;
			}
		return landed ? micros / 1_000_000 / landed : null;
	};
	const windows: RoutingOutcomeWindow[] = (
		[
			[7, groups.map((group) => group.days7)],
			[30, groups.map((group) => group.days30)],
		] as const
	).map(([days, rows]) => {
		const attempts = rows.reduce((total, row) => total + row.attempts, 0);
		const succeeded = rows.reduce((total, row) => total + row.succeeded, 0);
		return {
			days,
			attempts,
			succeeded,
			landedItems: rows.reduce((total, row) => total + row.landedItems, 0),
			successRate: attempts ? succeeded / attempts : null,
			costPerSuccessUsd: costPerLanded(rows),
		};
	});
	const week = windows.find((window) => window.days === 7);
	const month = windows.find((window) => window.days === 30);
	const compare = (
		recent: number | null | undefined,
		baseline: number | null | undefined,
		tolerance: number,
	) =>
		recent == null || baseline == null
			? "unknown"
			: recent > baseline * (1 + tolerance)
				? "up"
				: recent < baseline * (1 - tolerance)
					? "down"
					: "steady";
	const cost = compare(week?.costPerSuccessUsd, month?.costPerSuccessUsd, 0.1);
	const success = compare(week?.successRate, month?.successRate, 0.05);
	return {
		windows,
		trend: {
			costPerSuccess:
				cost === "up" ? "higher" : cost === "down" ? "lower" : cost,
			successRate:
				success === "up" ? "higher" : success === "down" ? "lower" : success,
		},
		agents: groups
			.filter((group) => group.days30.attempts > 0)
			.toSorted((a, b) => b.days30.attempts - a.days30.attempts)
			.slice(0, 12)
			.map((group) => ({
				executor: group.tool === "claude" ? "claude-code" : group.tool,
				model: group.model,
				attempts: group.days30.attempts,
				successRate: group.days30.succeeded / group.days30.attempts,
				costPerSuccessUsd: costPerLanded([group.days30]),
			})),
		byKind,
		...(taskLabels && { taskLabels }),
	};
}

async function readState(
	context: BaseContext,
	organizationId: string,
	includeTaskLabels = false,
): Promise<GetRoutingModeResult> {
	const [settings, decisions, measured, canEdit] = await Promise.all([
		listRoutingModeSettings(context.db, organizationId),
		listRecentRoutingDecisions(context.db, { organizationId, limit: 20 }),
		outcomes(context, organizationId, includeTaskLabels),
		isOwner(context, organizationId),
	]);
	const organization = settings.find(
		(row) => row.scope === "organization" && row.scopeId === organizationId,
	);
	return {
		organization: resolveRoutingMode({
			organization: organization
				? {
						mode: organization.mode,
						economySuccessFloor: organization.economySuccessFloor,
					}
				: undefined,
		}),
		canEdit,
		pins: settings.flatMap((row) =>
			row.scope === "organization"
				? []
				: [
						{
							scope: row.scope,
							scopeId: row.scopeId,
							label: row.label,
							mode: row.mode,
							updatedAt: row.updatedAt,
							updatedBy: row.updatedBy,
						},
					],
		),
		recentPicks: decisions.map(routingPick),
		outcomes: measured,
	};
}

function routingPick(row: RoutingDecisionRow) {
	return {
		id: row.id,
		at: row.createdAt,
		workItemId: row.workItemId,
		workTitle: row.workTitle,
		mode: row.mode,
		modeSource: row.modeSource,
		status: row.status,
		executor: row.executor,
		likelihood: row.likelihood,
		offered: row.offered,
		model: row.model,
		reason: row.reason,
	};
}

/** The runner policy revisions in effect while these decisions were made. */
async function policyRevisionsFor(
	context: BaseContext,
	organizationId: string,
	rows: readonly { createdAt: string }[],
): Promise<PolicyRevisionRow[]> {
	if (!rows.length || isD1CoreStore(context.env)) return [];
	const times = rows.map((row) => row.createdAt).toSorted();
	const revisions = await listRunnerPolicyRevisionsInEffect(
		context.db,
		organizationId,
		{ since: times[0]!, until: times.at(-1)!, limit: 50 },
	);
	return revisions.map(({ revision, updatedAt, policy }) => ({
		revision,
		updatedAt,
		rules: policy.routing?.rules ?? [],
	}));
}

const history = authed.history
	.use(AUTHZ.osRead)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		if (
			input.workItemId &&
			!(await getWorkItemById(context.db, input.workItemId, organizationId))
		)
			throw baseErrorConstructors.NOT_FOUND({ message: "Work Item not found" });
		const { explain, ...filters } = input;
		const page = await listRoutingHistory(context.db, {
			...filters,
			organizationId,
			collapse: input.collapse ?? !input.workItemId,
			since: input.since && new Date(input.since).toISOString(),
			until: input.until && new Date(input.until).toISOString(),
		});
		// A collapsed row carries the Attempts of every decision it groups.
		const attempts = await listRoutingDecisionAttempts(
			context.db,
			organizationId,
			page.data.flatMap((row) =>
				row.detail && row.workItemId
					? row.decisionIds.map((id) => ({ id, workItemId: row.workItemId }))
					: [],
			),
		);
		const revisions = explain
			? await policyRevisionsFor(context, organizationId, page.data)
			: [];
		return {
			nextCursor: page.nextCursor,
			data: page.data.map(({ decisionIds, ...row }) => ({
				...routingPick(row),
				decider: row.decider,
				workVersion: row.workVersion,
				detail: row.detail,
				...(explain && {
					diagnostic: explainRoutingDecision({
						at: row.createdAt,
						reason: row.reason,
						detail: row.detail,
						revision: policyRevisionAt(revisions, row.createdAt),
					}),
				}),
				repeatCount: row.repeatCount,
				attempts: attempts.flatMap(({ decisionId, workItemId, ...attempt }) =>
					decisionIds.includes(decisionId) && workItemId === row.workItemId
						? [attempt]
						: [],
				),
			})),
		};
	});

const get = authed.get
	.use(AUTHZ.settingsRead)
	.handler(async ({ context, input }) =>
		readState(context, requireOrgId(context), input.includeTaskLabels),
	);

const resolve = authed.resolve
	.use(AUTHZ.settingsRead)
	.handler(async ({ input, context }) => {
		const {
			workTitle: _title,
			workVersion: _version,
			workLabels: _labels,
			workIsCheck: _check,
			profileProjectId: _project,
			profileOwnerId: _owner,
			...resolved
		} = await resolveRoutingModeFor(context.db, {
			organizationId: requireOrgId(context),
			...input,
		});
		return resolved;
	});

const set = authed.set
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		if (!(await isOwner(context, organizationId)))
			throw baseErrorConstructors.FORBIDDEN({
				message: "Only an organization owner can change the routing mode",
			});
		const updatedBy = context.userId ?? context.user?.sub ?? null;
		const now = new Date().toISOString();
		if (input.scope === "organization") {
			await upsertRoutingModeSetting(context.db, {
				organizationId,
				scope: "organization",
				scopeId: organizationId,
				mode: input.mode,
				...(input.economySuccessFloor !== undefined
					? { economySuccessFloor: input.economySuccessFloor }
					: {}),
				updatedBy,
				now,
			});
			return readState(context, organizationId);
		}
		const work =
			input.scope === "work_item"
				? await resolveRoutingModeFor(context.db, {
						organizationId,
						workItemId: input.scopeId,
					})
				: null;
		const label = work
			? (work.workTitle ?? undefined)
			: (
					await getProjectByIdForOrganization(
						context.db,
						organizationId,
						input.scopeId,
					)
				)?.name;
		if (label === undefined)
			throw baseErrorConstructors.NOT_FOUND({
				message:
					input.scope === "project"
						? "No such project in this organization"
						: "No such Work Item in this organization",
			});
		await (input.mode === null
			? deleteRoutingModeSetting(context.db, {
					organizationId,
					scope: input.scope,
					scopeId: input.scopeId,
				})
			: upsertRoutingModeSetting(context.db, {
					organizationId,
					scope: input.scope,
					scopeId: input.scopeId,
					mode: input.mode satisfies RoutingMode,
					label: label.slice(0, 200),
					updatedBy,
					now,
				}));
		return readState(context, organizationId);
	});

type ProfileLayer = Awaited<
	ReturnType<typeof readRoutingProfileLayers>
>[number];

function applyProfileLayer(
	profile: typeof DEFAULT_ROUTING_PROFILE,
	layer: ProfileLayer,
) {
	const patch = readStoredRoutingProfilePatch(layer.patch);
	return patch ? applyRoutingProfilePatch(profile, patch) : profile;
}

/** The default route and route preferences for Work in this project and owner. */
export async function resolveRoutingProfileFor(
	db: BaseContext["db"],
	organizationId: string,
	projectId: string | null,
	ownerId: string | null,
) {
	const [organization, ...layers] = await readRoutingProfileLayers(
		db,
		organizationId,
		routingProfileScopes(organizationId, projectId, ownerId),
	);
	const organizationProfile = organization
		? applyProfileLayer(DEFAULT_ROUTING_PROFILE, organization)
		: DEFAULT_ROUTING_PROFILE;
	return {
		profile: layers.reduce(applyProfileLayer, organizationProfile),
		organizationProfile,
	};
}

async function scopeForProfile(
	context: BaseContext,
	organizationId: string,
	target: RoutingProfileTarget,
) {
	if (target.scope === "organization")
		return { scope: target.scope, scopeId: organizationId };
	const exists =
		target.scope === "project"
			? await getProjectByIdForOrganization(
					context.db,
					organizationId,
					target.scopeId,
				)
			: await getMemberByCanonicalUserId(
					memberDb(context),
					organizationId,
					target.scopeId,
				);
	if (!exists)
		throw baseErrorConstructors.NOT_FOUND({
			message:
				target.scope === "project"
					? "No such project in this organization"
					: "No such member in this organization",
		});
	return { scope: target.scope, scopeId: target.scopeId };
}

async function readProfile(
	context: BaseContext,
	organizationId: string,
	scope: Awaited<ReturnType<typeof scopeForProfile>>,
	canEdit: boolean,
): Promise<RoutingProfileState> {
	const scopes = routingProfileScopes(
		organizationId,
		scope.scope === "project" ? scope.scopeId : null,
		scope.scope === "owner" ? scope.scopeId : null,
	);
	const layers = await readRoutingProfileLayers(
		context.db,
		organizationId,
		scopes,
	);
	const layer = layers.pop()!;
	const inherited = layers.reduce(applyProfileLayer, DEFAULT_ROUTING_PROFILE);
	const effective = applyProfileLayer(inherited, layer);
	return {
		inherited,
		effective,
		patch: readStoredRoutingProfilePatch(layer.patch),
		canEdit,
	};
}

const getProfile = authed.getProfile
	.use(AUTHZ.settingsRead)
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const [scope, canEdit] = await Promise.all([
			scopeForProfile(context, organizationId, input),
			isOwner(context, organizationId),
		]);
		return readProfile(context, organizationId, scope, canEdit);
	});

const setProfile = authed.setProfile
	.use(AUTHZ.settingsWrite)
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		if (!(await isOwner(context, organizationId)))
			throw baseErrorConstructors.FORBIDDEN({
				message: "Only an organization owner can change routing profiles",
			});
		const scope = await scopeForProfile(context, organizationId, input);
		await saveRoutingProfile(
			context.db,
			organizationId,
			scope,
			input.patch,
			new Date().toISOString(),
		);
		return readProfile(context, organizationId, scope, true);
	});

export const routingModeRouter = os.router({
	get,
	history,
	resolve,
	set,
	getProfile,
	setProfile,
});
