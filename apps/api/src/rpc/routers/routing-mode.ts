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
	RoutingMode,
} from "@tedix/api-contract/schemas/routing-mode";
import type { RoutingProfileTarget } from "@tedix/api-contract/schemas/routing-profile";
import { resolveRoutingMode } from "@tedix/api-contract/utils/routing-mode";
import {
	explainRoutingDecision,
	policyRevisionAt,
	type PolicyRevisionRow,
} from "@tedix/api-contract/utils/routing-diagnostic";

import {
	getMemberByCanonicalUserId,
	getMemberByUserId,
} from "@tedix/db/queries/member-reads";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import { listRunnerPolicyRevisionsInEffect } from "@tedix/db/queries/runner-policy";
import {
	listRecentRoutingDecisions,
	listRoutingDecisionAttempts,
	listRoutingHistory,
} from "@tedix/db/queries/routing-mode/decisions";
import { saveRoutingProfile } from "@tedix/db/queries/routing-mode/profiles";
import {
	deleteRoutingModeSetting,
	listRoutingModeSettings,
	upsertRoutingModeSetting,
} from "@tedix/db/queries/routing-mode/settings";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { withoutBillingFigureText } from "@tedix/api-contract/utils/work-billing-figures";
import {
	AUTHZ,
	callerReceivesBillingFigures,
	withBillingFiguresPerReader,
} from "../orpc-authorization";
import { type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { requireOrgId } from "../org-scope";
import { ROUTING_MODE_AUDIT } from "../settings-audit";
import { resolveRoutingModeFor } from "./routing-mode-resolver";
import { readRoutingOutcomes } from "./routing-outcomes";
import { readRoutingProfile } from "./routing-profile-resolver";

const os = implement(routingModeContract).$context<BaseContext>();
const authed = os
	.use(withAuth)
	.use(withBillingFiguresPerReader)
	.use(osAudit(ROUTING_MODE_AUDIT, routingModeContract));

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
				context.db,
				organizationId,
				context.userId,
			)
		: await getMemberByUserId(context.db, organizationId, context.user.sub);
	return member?.status === "active" && member.role === "owner";
}

async function readState(
	context: BaseContext,
	organizationId: string,
	includeTaskLabels = false,
): Promise<GetRoutingModeResult> {
	const [settings, decisions, measured, canEdit] = await Promise.all([
		listRoutingModeSettings(context.db, organizationId),
		listRecentRoutingDecisions(context.db, { organizationId, limit: 20 }),
		readRoutingOutcomes(context, organizationId, includeTaskLabels),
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
	if (!rows.length) return [];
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
		const includesFigures = callerReceivesBillingFigures(context);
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
			data: page.data.map(({ decisionIds, ...row }) => {
				const { detail } = row;
				const menuIndex =
					detail?.scoring?.choices.findIndex(
						(choice) => choice.key === detail.chosenKey,
					) ?? -1;
				return {
					...routingPick(row),
					decider: row.decider,
					workVersion: row.workVersion,
					detail: detail && {
						...detail,
						...(!includesFigures &&
							detail.scoring && {
								scoring: {
									...detail.scoring,
									summary: withoutBillingFigureText(detail.scoring.summary),
								},
							}),
						selectedRank: menuIndex < 0 ? null : menuIndex,
					},
					...(explain && {
						diagnostic: explainRoutingDecision({
							at: row.createdAt,
							reason: row.reason,
							detail,
							revision: policyRevisionAt(revisions, row.createdAt),
						}),
					}),
					repeatCount: row.repeatCount,
					attempts: attempts.flatMap(({ decisionId, workItemId, ...attempt }) =>
						decisionIds.includes(decisionId) && workItemId === row.workItemId
							? [attempt]
							: [],
					),
				};
			}),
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
					context.db,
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

const getProfile = authed.getProfile
	.use(AUTHZ.settingsRead)
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const [scope, canEdit] = await Promise.all([
			scopeForProfile(context, organizationId, input),
			isOwner(context, organizationId),
		]);
		return readRoutingProfile(context.db, organizationId, scope, canEdit);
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
		return readRoutingProfile(context.db, organizationId, scope, true);
	});

export const routingModeRouter = os.router({
	get,
	history,
	resolve,
	set,
	getProfile,
	setProfile,
});
