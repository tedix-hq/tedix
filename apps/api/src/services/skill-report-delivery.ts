import type {
	AuthorizedSkillReportDelivery,
	SkillReportDelivery,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { normalizeOsOutputInput } from "@tedix/api-contract/utils/os-output-input";
import {
	WebPushPreferencesSchema,
	workspaceMuteState,
} from "@tedix/api-contract/schemas/web-push";
import { getMemberByCanonicalUserId } from "@tedix/db/queries/member-reads";
import { getMembersByOrganization } from "@tedix/db/queries/member-memberships";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import { getSkillSchedule } from "@tedix/db/queries/skill-schedules/reads";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { listPushConfigs } from "@tedix/db/queries/web-push";
import { requireSavableText } from "../lib/savable-text";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { resolveRunAccessEnvelope } from "../rpc/routers/os-output-access";
import { requireWorkspace } from "../rpc/routers/workspace-guards";
import { queryDb } from "../rpc/routers/workspace-request-context";
import { attachOutputEditor } from "./os-output-editor";
import { deterministicUuid } from "./provisional-outcome-promotion";
import { sendPushToDevices, webPushKeys } from "./web-push";
import { workspacePushVisibilityKey } from "./workspace-chat-push";
import { saveNewOutput } from "./workspace-output-revisions";
import { getOsOutputWithCurrentRevision } from "./workspace-output-revisions";

async function requireReportDestination(
	context: BaseContext,
	organizationId: string,
	workspaceId: string,
	tediId: string | null,
	scheduler: string,
) {
	const scope = { organizationId, workspaceId };
	const [schedulerRole, tedi, tediRole] = await Promise.all([
		readWorkspaceRuntimeRole(context.db, scope, {
			actorKind: "user",
			actorId: scheduler,
		}),
		tediId
			? getTediByIdForOrganization(context.db, tediId, organizationId)
			: null,
		tediId
			? readWorkspaceRuntimeRole(context.db, scope, {
					actorKind: "tedi",
					actorId: tediId,
				})
			: null,
	]);
	if (
		!operationAllowed(schedulerRole, "outputs.write") ||
		tedi?.status !== "active" ||
		!operationAllowed(tediRole, "outputs.write")
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Choose a workspace where you and the tedi can both save documents.",
		);
}

async function reportRecipient(
	context: BaseContext,
	scope: { organizationId: string; workspaceId: string },
	person: Awaited<ReturnType<typeof getMemberByCanonicalUserId>> | undefined,
) {
	if (person?.status !== "active" || person.kind !== "human" || !person.userId)
		return null;
	const role = await readWorkspaceRuntimeRole(context.db, scope, {
		actorKind: "user",
		actorId: person.descopeUserId ?? person.userId,
	});
	return operationAllowed(role, "outputs.read")
		? { id: person.userId, name: person.name ?? person.email ?? person.userId }
		: null;
}

export async function listSkillReportRecipients(
	context: BaseContext,
	input: {
		organizationId: string;
		workspaceId: string;
		tediId: string;
		search?: string;
	},
) {
	await requireWorkspace(context, input.workspaceId);
	await requireReportDestination(
		context,
		input.organizationId,
		input.workspaceId,
		input.tediId,
		context.user!.sub!,
	);
	const people = await getMembersByOrganization(
		context.db,
		input.organizationId,
		{
			status: "active",
			search: input.search,
			limit: 50,
		},
	);
	return (
		await Promise.all(
			people.map((person) => reportRecipient(context, input, person)),
		)
	).filter((person) => person !== null);
}

async function verifiedRecipients(
	context: BaseContext,
	organizationId: string,
	delivery: SkillReportDelivery,
) {
	const scope = { organizationId, workspaceId: delivery.workspaceId };
	return Promise.all(
		[...new Set(delivery.recipientIds)].map(async (userId) =>
			reportRecipient(
				context,
				scope,
				await getMemberByCanonicalUserId(context.db, organizationId, userId),
			),
		),
	);
}

export async function authorizeSkillReportDelivery(
	context: BaseContext,
	organizationId: string,
	tediId: string | null,
	authorizedBy: string,
	delivery: SkillReportDelivery,
): Promise<AuthorizedSkillReportDelivery> {
	await requireWorkspace(context, delivery.workspaceId);
	await requireReportDestination(
		context,
		organizationId,
		delivery.workspaceId,
		tediId,
		context.user!.sub!,
	);
	const people = await verifiedRecipients(context, organizationId, delivery);
	if (people.some((person) => !person))
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Only active members who can read this workspace can receive the report.",
		);
	return {
		...delivery,
		recipientIds: people.flatMap((person) => (person ? [person.id] : [])),
		authorizedBy,
		authorizedAt: new Date().toISOString(),
	};
}

export async function saveScheduledSkillReport(
	context: BaseContext & { organizationId: string },
	input: { runId: string; executionEpoch: number; markdown: string },
) {
	const { organizationId } = context;
	const run = await getSkillRun(
		context.db,
		input.runId,
		organizationId,
		context.env.ENVIRONMENT,
	);
	if (
		!run ||
		run.tediId !== context.tediId ||
		run.createdBy !== "schedule" ||
		run.executionEpoch !== input.executionEpoch ||
		run.status !== "running" ||
		run.restartRequestedAt ||
		run.workflowRetiredAt
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Report delivery requires the current scheduled workflow run.",
		);
	const [schedule, skill] = await Promise.all([
		getSkillSchedule(context.db, run.skillId, organizationId),
		getSkillEntry(context.db, run.skillId, organizationId),
	]);
	const delivery = schedule?.reportDelivery;
	if (
		!delivery ||
		!skill ||
		skill.tediId !== run.tediId ||
		schedule.tediId !== run.tediId ||
		!run.startedAt ||
		Date.parse(delivery.authorizedAt) > Date.parse(run.startedAt)
	)
		return { outputId: null };

	const scheduler = await getMemberByCanonicalUserId(
		context.db,
		organizationId,
		delivery.authorizedBy,
	);
	if (
		scheduler?.status !== "active" ||
		scheduler.kind !== "human" ||
		(scheduler.role !== "owner" && scheduler.role !== "admin") ||
		!scheduler.descopeUserId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The person who set up delivery no longer has permission.",
		);
	const workspace = await requireWorkspace(context, delivery.workspaceId);
	await requireReportDestination(
		context,
		organizationId,
		workspace.id,
		run.tediId,
		scheduler.descopeUserId,
	);
	const accessEnvelope = await resolveRunAccessEnvelope(context, {
		organizationId,
		skillRunId: run.id,
	});
	if (!accessEnvelope)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The report's source access could not be verified.",
		);
	requireSavableText(input.markdown);
	const body = OsOutputContentSchema.parse(
		normalizeOsOutputInput(input.markdown),
	);
	const outputId = await deterministicUuid(`scheduled-report:${run.id}`);
	const revisionId = await deterministicUuid(
		`scheduled-report-revision:${run.id}`,
	);
	const scope = { organizationId, workspaceId: workspace.id, outputId };
	const database = queryDb(context);
	let saved = await getOsOutputWithCurrentRevision(
		database,
		scope,
		context.env.R2_BUCKET,
	);
	if (saved) return { outputId };
	const now = new Date().toISOString();
	const accountability = {
		organizationId,
		createdByKind: "tedi" as const,
		createdById: run.tediId,
		createdAt: now,
	};
	try {
		saved = await saveNewOutput(
			database,
			{
				...accountability,
				id: outputId,
				workspaceId: workspace.id,
				kind: "document",
				title: `${Array.from(skill.title).slice(0, 140).join("")} · ${now.slice(0, 10)}`,
				status: "active",
				currentRevisionId: revisionId,
				updatedAt: now,
			},
			{
				...accountability,
				id: revisionId,
				outputId,
				revision: 1,
				content: JSON.stringify(body),
				skillRunId: run.id,
				skillId: run.skillId,
				accessEnvelope,
				note: null,
			},
		);
	} catch (error) {
		if (
			await getOsOutputWithCurrentRevision(
				database,
				scope,
				context.env.R2_BUCKET,
			)
		)
			return { outputId };
		throw error;
	}
	await attachOutputEditor(context, saved.output, { workspace, ...saved });
	const keys = webPushKeys(context.env);
	if (keys) {
		// Recheck each recipient and send only a link; the Output still enforces
		// access to every protected source when the person opens it.
		const notify = async () => {
			for (const person of await verifiedRecipients(
				context,
				organizationId,
				delivery,
			)) {
				if (!person) continue;
				const recipient = { organizationId, userId: person.id };
				const prefs = WebPushPreferencesSchema.safeParse(
					(await listPushConfigs(context.db, recipient, "preferences"))[0]
						?.value,
				);
				if (
					prefs.success &&
					workspaceMuteState(prefs.data, workspace.id, Date.now()).muted
				)
					continue;
				await sendPushToDevices(context, recipient, keys, {
					title: "Scheduled report ready",
					body: "Open the report in Tedix.",
					url: `/outputs/${outputId}`,
					conversationId: workspacePushVisibilityKey(workspace.id),
					tag: `scheduled-report:${outputId}`,
				});
			}
		};
		await notify().catch((error: unknown) => {
			console.warn("[scheduled-report] notifications unavailable", {
				runId: run.id,
				error: error instanceof Error ? error.name : "unknown",
			});
		});
	}
	return { outputId };
}
