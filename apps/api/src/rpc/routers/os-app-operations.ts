import { call as callProcedure } from "@orpc/server";
import { z } from "zod";
import { RunWorkspaceSkillNowInputSchema } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import {
	verifyWorkspaceAppSession,
	verifyAppCallGrant,
	mintAppCallGrant,
} from "@tedix/auth/workspace-app-session";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { getRequestOrganizationMembership } from "../org-membership";
import { loadAppRuntimeDraft } from "../../services/os-app-runtime-code";
import { SHARE_SESSION_PRINCIPAL_KIND } from "../../lib/os-share-app-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { queryDb } from "./workspace-request-context";
import {
	internal,
	openedSession,
	operate,
	read,
	resolve,
} from "./os-app-runtime-shared";
import {
	callAppRuntime,
	guestCapability,
	invokeOutputCapability,
	readAppOutput,
} from "./os-app-operation-helpers";

export const readOutput = read.readOutput.handler(({ context, input }) =>
	readAppOutput(context, input),
);
export const listOperations = read.listOperations.handler(
	async ({ context, input }) => {
		const scope = await resolve(context, input);
		const revision = await getOsGadgetRevision(queryDb(context), {
			organizationId: scope.organizationId,
			revisionId: scope.revisionId,
		});
		if (!revision || revision.gadgetId !== scope.gadgetId)
			throw createError(ErrorCodes.NOT_FOUND, "App revision unavailable");
		const manifest = OsGadgetManifestSchema.parse(
			JSON.parse(revision.manifest),
		);
		if (manifest.entry !== "tedix:runtime/v1")
			throw createError(ErrorCodes.BAD_REQUEST, "App has no server runtime");
		return {
			revisionId: scope.revisionId,
			operations: manifest.operations ?? [],
		};
	},
);
export const invokeOperation = operate.invokeOperation.handler(
	async ({ context, input }) => {
		const { code } = await openedSession(context, input);
		const operation = code.manifest.operations?.find(
			(operation) => operation.name === input.name,
		);
		if (!operation)
			throw createError(ErrorCodes.NOT_FOUND, "App operation unavailable");
		const parsed = z
			.fromJSONSchema(operation.input as Parameters<typeof z.fromJSONSchema>[0])
			.safeParse(input.input);
		if (!parsed.success)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"App operation input does not match its schema",
			);
		return callProcedure(
			call,
			{
				workspaceId: input.workspaceId,
				gadgetId: input.gadgetId,
				session: input.session,
				method: operation.name,
				args: [input.input],
			},
			{ context },
		);
	},
);
export const call = read.call.handler(({ context, input }) =>
	callAppRuntime(context, input),
);

export const capability = internal.capability.handler(
	async ({ context, input }) => {
		const session = await verifyWorkspaceAppSession(
			context.env.SECRETS_MASTER_KEY,
			input.session,
		);
		if (session.principal.kind === SHARE_SESSION_PRINCIPAL_KIND)
			return guestCapability(context, session, input);
		// The call's signed grant records the access recheck for this app session.
		const checkedRead =
			input.callGrant && !session.proposalId
				? verifyAppCallGrant(
						context.env.SECRETS_MASTER_KEY,
						input.callGrant,
						session.sessionId,
					)
				: null;
		const actorUserId = session.actorUserId;
		const checkedMachine = actorUserId ? null : await checkedRead;
		const outputVersions = input.operation === "outputs.versions";
		const goalRead = input.operation === "goals.read";
		if (
			!actorUserId &&
			(session.previewId ||
				(!(
					input.operation === "work.read" && checkedMachine?.machineWorkRead
				) &&
					!(outputVersions && checkedMachine?.tediOutputVersions) &&
					!(goalRead && checkedMachine?.goalRead)))
		)
			throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
		// The member row, the caller's current access and the slot lookup are
		// independent reads; one round of waiting instead of three.
		const memberRead = actorUserId
			? getRequestOrganizationMembership(
					context,
					session.organizationId,
					actorUserId,
				)
			: null;
		const resourcesRead =
			outputVersions || goalRead
				? null
				: listOsWorkspaceResources(queryDb(context), {
						organizationId: session.organizationId,
						workspaceId: session.workspaceId,
						status: "active",
						slots: [input.slot],
						limit: 1,
					});
		// Settle both even when one fails, so neither rejects unobserved.
		void memberRead?.catch(() => {});
		void resourcesRead?.catch(() => {});
		const member = await memberRead;
		const acting: BaseContext = actorUserId
			? {
					...context,
					authType: "user",
					organizationId: session.organizationId,
					headers: new Headers(),
					userRole: member?.status === "active" ? member.role : undefined,
					user: {
						sub: actorUserId,
						permissions: session.actorPermissions ?? [],
						roles: [],
						iss: "tedix:workspace-app",
						exp: session.expiresAt,
					},
					externalAgentPrincipalId:
						session.principal.kind === "external_agent"
							? session.principal.id
							: undefined,
				}
			: {
					env: context.env,
					db: context.db,
					headers: new Headers({ "X-Service-Binding": "true" }),
					url: context.url,
					rateLimiter: context.rateLimiter,
					authType: "service-binding",
					organizationId: session.organizationId,
					tediScopes: [goalRead ? "mcp:memory.read" : "mcp:work.read"],
					tediId:
						session.principal.kind === "tedi"
							? session.principal.id
							: undefined,
					externalAgentPrincipalId:
						session.principal.kind === "external_agent"
							? session.principal.id
							: undefined,
				};
		const checked = await checkedRead;
		const scope = checked
			? {
					organizationId: session.organizationId,
					workspaceId: session.workspaceId,
					gadgetId: session.gadgetId,
					revisionId: checked.revisionId,
					role: checked.role,
				}
			: await resolve(acting, session);
		if (
			scope.organizationId !== session.organizationId ||
			(!session.previewId && scope.revisionId !== session.revisionId)
		)
			throw createError(ErrorCodes.FORBIDDEN, "App session is stale");
		// A draft can change under its id, so it is re-read and digested; a
		// published revision is immutable and the signed session carries its grants.
		let grants = session.grants;
		if (session.proposalId) {
			const draft = await loadAppRuntimeDraft(
				queryDb(acting),
				scope,
				session.proposalId,
			);
			if (
				draft.digest !== session.codeDigest ||
				draft.sequence !== session.proposalSequence
			)
				throw createError(ErrorCodes.CONFLICT, "App code changed");
			grants = draft.grants;
		}
		if (
			!appRuntimePermission({
				...session,
				operation: input.operation,
				slot: input.slot,
			}).allowed ||
			!appRuntimePermission({
				role: scope.role,
				grants,
				operation: input.operation,
				slot: input.slot,
			}).allowed
		)
			throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
		if (
			session.previewId &&
			input.operation !== "outputs.read" &&
			!outputVersions &&
			input.operation !== "skills.read" &&
			input.operation !== "work.read"
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Preview resources are read-only",
			);
		if (goalRead) {
			if (!checked?.goalRead || (actorUserId && member?.status !== "active"))
				throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
			const { readWorkspaceAppGoals } =
				await import("../../services/os-app-goal-read");
			return readWorkspaceAppGoals(acting, input.args);
		}
		if (outputVersions) {
			if (actorUserId && member?.status !== "active")
				throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
			const { readWorkspaceAppOutputVersions } =
				await import("./os-app-output-versions");
			return readWorkspaceAppOutputVersions(
				acting,
				{
					workspaceId: scope.workspaceId,
					gadgetId: scope.gadgetId,
					ownPhotoUploaderId:
						!session.previewId &&
						session.principal.kind === "user" &&
						session.role === "use" &&
						scope.role === "use"
							? actorUserId
							: undefined,
					mayPin:
						!session.previewId &&
						[session.role, scope.role].every(
							(role) => role === "owner" || role === "build",
						),
				},
				input.args,
			);
		}
		const [resource] = (await resourcesRead) ?? [];
		if (!resource)
			throw createError(ErrorCodes.NOT_FOUND, "App resource slot unavailable");
		if (
			input.operation === "outputs.read" ||
			input.operation === "outputs.patch" ||
			input.operation === "outputs.write"
		) {
			return invokeOutputCapability({
				acting,
				input: { operation: input.operation, args: input.args },
				memberIsActive: member?.status === "active",
				resource,
				scope,
				session,
				waitUntil: context.waitUntil,
			});
		}
		if (input.operation === "outputs.notice") {
			if (
				member?.status !== "active" ||
				session.principal.kind !== "user" ||
				!actorUserId ||
				session.principal.id !== actorUserId
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Notices require the signed-in organizer",
				);
			const { programmeNotice } =
				await import("../../services/os-programme-notice");
			return programmeNotice(acting, resource, grants, input.args);
		}
		if (input.operation === "outputs.signoff") {
			if (
				member?.status !== "active" ||
				session.principal.kind !== "user" ||
				!actorUserId ||
				session.principal.id !== actorUserId
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Sign-off needs a signed-in person",
				);
			const { signoffCapability } =
				await import("../../services/os-app-signoff");
			return signoffCapability(acting, resource, actorUserId, input.args);
		}
		if (input.operation === "skills.read") {
			const { readWorkspaceAppSkill } =
				await import("../../services/os-app-skill-read");
			return readWorkspaceAppSkill(acting, resource, input.args);
		}
		if (input.operation === "work.setDueDate") {
			if (
				member?.status !== "active" ||
				session.principal.kind !== "user" ||
				session.principal.id !== actorUserId
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Work dates require a signed-in organizer",
				);
			const { setAppWorkDueDate } =
				await import("../../services/os-app-prep-tasks");
			return setAppWorkDueDate(acting, resource, input.args);
		}
		if (input.operation === "work.read") {
			const { readWorkspaceAppWork } =
				await import("../../services/os-app-work-read");
			return readWorkspaceAppWork(acting, session, resource, input.args);
		}
		if (input.operation === "skills.run") {
			if (resource.providerId !== "tedix" || resource.resourceType !== "skill")
				throw createError(ErrorCodes.FORBIDDEN, "Slot is not a skill");
			const { runNow } = await import("./schedule-actions");
			const args = z.record(z.string(), z.unknown()).parse(input.args);
			const skillInput = RunWorkspaceSkillNowInputSchema.parse({
				...args,
				workspaceId: scope.workspaceId,
				skillId: resource.providerResourceId,
			});
			return JsonValueSchema.parse(
				await callProcedure(runNow, skillInput, {
					context: acting,
				}),
			);
		}
		const { callWorkspaceAppConnection } =
			await import("../../services/os-app-connection");
		return callWorkspaceAppConnection(acting, session, resource, input.args);
	},
);
