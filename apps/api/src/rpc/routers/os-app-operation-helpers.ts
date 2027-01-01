import {
	type AppRuntimeArgumentsSchema,
	AppRuntimeConfigSchema,
} from "@tedix/api-contract/schemas/os-app-runtime";
import type { z } from "zod";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { mintAppCallGrant } from "@tedix/auth/workspace-app-session";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { getOsOutput } from "../../services/workspace-output-storage-reads";
import { parseOutputContentWithImages } from "../../services/os-output-assets";
import { readFullOutputRevision } from "../../services/workspace-output-revisions";
import { getRequestOrganizationMembership } from "../org-membership";
import {
	parseDerivedAccessEnvelope,
	authorizeDerivedOutputSources,
} from "../../services/os-derived-resource-access";
import {
	loadAppRuntimeDraft,
	runAppRuntimeCall,
} from "../../services/os-app-runtime-code";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { hasRequiredScope } from "../orpc-authorization";
import { queryDb } from "./workspace-request-context";
import { openedSession, verifiedSession } from "./os-app-runtime-shared";

export {
	guestCapability,
	invokeOutputCapability,
} from "./os-app-capability-helpers";

export async function readAppOutput(
	context: BaseContext,
	input: Parameters<typeof openedSession>[1] & { slot: string },
) {
	const { scope, session, code } = await openedSession(context, input);
	if (
		session.previewId ||
		!appRuntimePermission({
			role: scope.role,
			grants: code.grants,
			operation: "outputs.read",
			slot: input.slot,
		}).allowed ||
		!appRuntimePermission({
			role: session.role,
			grants: session.grants,
			operation: "outputs.read",
			slot: input.slot,
		}).allowed
	)
		throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
	const db = queryDb(context);
	const [resource] = await listOsWorkspaceResources(db, {
		organizationId: scope.organizationId,
		workspaceId: scope.workspaceId,
		status: "active",
		slots: [input.slot],
		limit: 1,
	});
	if (!resource)
		throw createError(ErrorCodes.NOT_FOUND, "App resource slot unavailable");
	if (resource.providerId !== "tedix" || resource.resourceType !== "output")
		throw createError(ErrorCodes.FORBIDDEN, "Slot is not an Output");
	const output = await getOsOutput(db, {
		organizationId: scope.organizationId,
		outputId: resource.providerResourceId,
	});
	if (
		!output ||
		output.workspaceId !== scope.workspaceId ||
		output.status !== "active" ||
		!output.currentRevisionId
	)
		throw createError(ErrorCodes.NOT_FOUND, "Granted Output unavailable");
	const revision = await readFullOutputRevision(db, {
		organizationId: scope.organizationId,
		revisionId: output.currentRevisionId,
	});
	const envelope = parseDerivedAccessEnvelope(revision?.accessEnvelope ?? null);
	const member =
		context.authType === "user" && scope.actorUserId
			? await getRequestOrganizationMembership(
					context,
					scope.organizationId,
					scope.actorUserId,
				)
			: null;
	const crossOrg =
		context.organizationId !== scope.organizationId ||
		(context.authType === "user" && member?.status !== "active");
	if (
		!revision ||
		revision.outputId !== output.id ||
		!envelope ||
		(crossOrg
			? envelope.sources.length !== 0
			: !(await authorizeDerivedOutputSources(context, {
					organizationId: scope.organizationId,
					accessEnvelope: envelope,
				})))
	)
		throw createError(ErrorCodes.FORBIDDEN, "Output source access unavailable");
	// A shared app has no image call to answer a reference with.
	return OsOutputContentSchema.parse(
		await parseOutputContentWithImages(revision),
	);
}

export async function callAppRuntime(
	context: BaseContext,
	input: Parameters<typeof verifiedSession>[1] & {
		method: string;
		args: z.output<typeof AppRuntimeArgumentsSchema>;
	},
) {
	const started = Date.now();
	const { scope, session } = await verifiedSession(context, input);
	// A gateway's authorization for another tool does not delegate Work reads.
	const scopedCaller = { ...context, serviceBindingAuthorization: undefined };
	const machineWorkRead =
		context.authType !== "user" &&
		!session.actorUserId &&
		!session.previewId &&
		hasRequiredScope(scopedCaller, "apps:read") &&
		hasRequiredScope(scopedCaller, "mcp:work.read");
	const tediOutputVersions =
		session.principal.kind === "tedi" &&
		!session.actorUserId &&
		!session.previewId &&
		hasRequiredScope(scopedCaller, "apps:read") &&
		hasRequiredScope(scopedCaller, "os:read");
	const goalRead =
		!session.previewId &&
		(context.authType === "user" ||
			hasRequiredScope(scopedCaller, "apps:read")) &&
		hasRequiredScope(scopedCaller, "mcp:memory.read");
	// A published revision never changes, so the signed session already
	// carries its grants and settings and the host reads its code itself.
	// A draft can change under its id and is re-read with its files.
	const code = session.proposalId
		? await (async () => {
				const draft = await loadAppRuntimeDraft(
					queryDb(context),
					scope,
					session.proposalId!,
				);
				if (
					draft.digest !== session.codeDigest ||
					draft.sequence !== session.proposalSequence
				)
					throw createError(ErrorCodes.CONFLICT, "App code changed");
				return draft;
			})()
		: {
				revision: session.revision,
				grants: session.grants,
				config: AppRuntimeConfigSchema.parse(session.config ?? { version: 1 }),
			};
	context.serverTiming?.push(`resolve;dur=${Date.now() - started}`);
	const run = session.previewId
		? runAppRuntimeCall
		: (await import("../../services/os-app-triggers")).runInteractiveAppCall;
	const result = await run(
		context.env,
		queryDb(context),
		{
			organizationId: scope.organizationId,
			workspaceId: scope.workspaceId,
			gadgetId: scope.gadgetId,
			revisionId: session.revisionId,
			code,
			role: scope.role,
			session: input.session,
			method: input.method,
			args: input.args,
			createdBy: scope.principal,
			declaredRead: session.readMethods.includes(input.method),
			timing: context.serverTiming,
			callGrant: session.proposalId
				? undefined
				: await mintAppCallGrant(context.env.SECRETS_MASTER_KEY, {
						sessionId: session.sessionId,
						role: scope.role,
						revisionId: scope.revisionId,
						machineWorkRead: machineWorkRead ? true : undefined,
						tediOutputVersions: tediOutputVersions ? true : undefined,
						goalRead: goalRead ? true : undefined,
					}),
		},
		context.waitUntil,
	);
	return { result };
}
