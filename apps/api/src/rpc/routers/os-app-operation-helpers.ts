import { requireSavableText } from "../../lib/savable-text";
import {
	type AppRuntimeArgumentsSchema,
	AppRuntimeConfigSchema,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { call as callProcedure } from "@orpc/server";
import { z } from "zod";
import {
	OsOutputContentInputSchema,
	OsOutputContentSchema,
	OsOutputPatchSchema,
} from "@tedix/api-contract/schemas/os-output-content";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import {
	mintAppCallGrant,
	type verifyWorkspaceAppSession,
} from "@tedix/auth/workspace-app-session";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { getOsOutput } from "../../services/workspace-output-storage-reads";
import { parseOutputContentWithImages } from "../../services/os-output-assets";
import {
	getOsOutputRevision,
	getOsOutputWithCurrentRevision,
	readStoredOutputRevision,
	createOsOutputRevision,
} from "../../services/workspace-output-revisions";
import { getRequestOrganizationMembership } from "../org-membership";
import {
	parseDerivedAccessEnvelope,
	authorizeDerivedOutputSources,
} from "../../services/os-derived-resource-access";
import {
	loadAppRuntimeDraft,
	runAppRuntimeCall,
} from "../../services/os-app-runtime-code";
import { resolveGuestAppCapabilityScope } from "../../lib/os-share-app-capability";
import { readGuestAppSlot } from "../../lib/os-share-app-outputs";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { hasRequiredScope } from "../orpc-authorization";
import { queryDb } from "./workspace-request-context";
import { openedSession, verifiedSession } from "./os-app-runtime-shared";

type AppSession = Awaited<ReturnType<typeof verifyWorkspaceAppSession>>;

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
	const revision = await getOsOutputRevision(db, {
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
			timing: context.serverTiming,
			callGrant: session.proposalId
				? undefined
				: await mintAppCallGrant(context.env.SECRETS_MASTER_KEY, {
						sessionId: session.sessionId,
						role: scope.role,
						revisionId: scope.revisionId,
						machineWorkRead: machineWorkRead ? true : undefined,
					}),
		},
		context.waitUntil,
	);
	return { result };
}

/**
 * A share-link guest's app asked for a resource. The guest holds no
 * connected accounts and no membership, so the only capability is reading
 * a granted Output whose access envelope names no sources; the share
 * session and its link must still be live, and the link must be the one
 * the app session was minted for.
 */
export async function guestCapability(
	context: BaseContext,
	session: AppSession,
	input: { operation: string; slot: string; args?: unknown },
) {
	const db = queryDb(context);
	const scope = await resolveGuestAppCapabilityScope(db, session);
	if (!scope) throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
	// Scope resolution checked the live revision; its signed grants are immutable.
	const grants = session.grants;
	if (input.operation === "skills.read") {
		const { approvedGuestSkillRead } =
			await import("../../services/os-share-skill-read-grants");
		const approved = await approvedGuestSkillRead(db, scope, input.slot);
		if (
			!approved ||
			!appRuntimePermission({
				role: "use",
				grants,
				operation: "skills.read",
				slot: input.slot,
			}).allowed
		)
			throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
		const { ROLE_PERMISSION_GRANTS } = await import("@tedix/auth/rbac");
		const { readWorkspaceAppSkill } =
			await import("../../services/os-app-skill-read");
		const acting: BaseContext = {
			...context,
			organizationId: scope.organizationId,
			authType: "user",
			userRole: approved.member.role,
			userId: approved.grant.approvedByUserId,
			oidcScopes: undefined,
			headers: new Headers(),
			externalAgentPrincipalId: undefined,
			user: {
				sub: approved.member.descopeUserId,
				permissions: [
					...ROLE_PERMISSION_GRANTS[approved.member.role as "owner" | "admin"],
				],
				roles: [],
				iss: "tedix:share-slot-approval",
				exp: session.expiresAt,
			},
		};
		return readWorkspaceAppSkill(acting, approved.resource, input.args);
	}
	if (input.operation !== "outputs.read")
		throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
	const read = await readGuestAppSlot(db, scope, grants, input.slot);
	if (!read) throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
	return JsonValueSchema.parse(read);
}

export async function invokeOutputCapability({
	acting,
	input,
	memberIsActive,
	resource,
	scope,
	session,
	waitUntil,
}: {
	acting: BaseContext;
	input: {
		operation: "outputs.read" | "outputs.patch" | "outputs.write";
		args: unknown;
	};
	memberIsActive: boolean;
	resource: Awaited<ReturnType<typeof listOsWorkspaceResources>>[number];
	scope: { organizationId: string; workspaceId: string };
	session: AppSession;
	waitUntil: BaseContext["waitUntil"];
}) {
	if (resource.providerId !== "tedix" || resource.resourceType !== "output")
		throw createError(ErrorCodes.FORBIDDEN, "Slot is not an Output");
	const outputScope = {
		organizationId: scope.organizationId,
		workspaceId: scope.workspaceId,
		outputId: resource.providerResourceId,
	};
	const current =
		input.operation === "outputs.read"
			? await getOsOutputWithCurrentRevision(queryDb(acting), outputScope)
			: undefined;
	const output =
		input.operation === "outputs.read"
			? current?.output
			: await getOsOutput(queryDb(acting), outputScope);
	if (
		!output ||
		output.workspaceId !== scope.workspaceId ||
		output.status !== "active" ||
		!output.currentRevisionId
	)
		throw createError(ErrorCodes.NOT_FOUND, "Granted Output unavailable");
	const revision =
		current?.revision ??
		(await (
			input.operation === "outputs.read" || output.kind !== "sheet"
				? getOsOutputRevision
				: readStoredOutputRevision
		)(queryDb(acting), {
			organizationId: scope.organizationId,
			revisionId: output.currentRevisionId,
			workspaceId: scope.workspaceId,
		}));
	const envelope = parseDerivedAccessEnvelope(revision?.accessEnvelope ?? null);
	if (
		!revision ||
		revision.outputId !== output.id ||
		!envelope ||
		(!memberIsActive && envelope.sources.length !== 0) ||
		!(await authorizeDerivedOutputSources(acting, {
			organizationId: scope.organizationId,
			accessEnvelope: envelope,
		}))
	)
		throw createError(ErrorCodes.FORBIDDEN, "Output source access unavailable");
	if (input.operation === "outputs.read")
		return JsonValueSchema.parse({
			output,
			revision: { ...revision, content: JSON.parse(revision.content) },
		});
	requireSavableText(input.args);
	if (input.operation === "outputs.patch") {
		const patch = OsOutputPatchSchema.parse(input.args);
		if (patch.kind !== output.kind)
			throw createError(ErrorCodes.BAD_REQUEST, "Output kind mismatch");
		const { outputsPatchDocument, outputsPatchSlides, outputsSetSheetRange } =
			await import("./os-output-edits");
		const base = {
			outputId: output.id,
			expectedRevision: patch.expectedRevision,
		};
		const patched =
			patch.kind === "document"
				? await callProcedure(
						outputsPatchDocument,
						{ ...base, ops: patch.ops },
						{ context: acting },
					)
				: patch.kind === "presentation"
					? await callProcedure(
							outputsPatchSlides,
							{ ...base, ops: patch.ops },
							{ context: acting },
						)
					: await callProcedure(
							outputsSetSheetRange,
							{
								...base,
								startRow: patch.startRow,
								startColumn: patch.startColumn,
								cells: patch.cells,
							},
							{ context: acting },
						);
		return JsonValueSchema.parse(patched);
	}
	const args = z
		.object({
			content: OsOutputContentInputSchema,
			expectedRevision: z.number().int().positive(),
		})
		.strict()
		.parse(input.args);
	if (args.content.kind !== output.kind)
		throw createError(ErrorCodes.BAD_REQUEST, "Output kind mismatch");
	const result = await createOsOutputRevision(
		queryDb(acting),
		{
			id: crypto.randomUUID(),
			organizationId: scope.organizationId,
			outputId: output.id,
			content: JSON.stringify(canonicalizeOutputContent(args.content)),
			expectedRevision: args.expectedRevision,
			createdByKind:
				session.principal.kind === "external_agent" ? "external_agent" : "user",
			// A trigger acts for the person who saved the app revision.
			createdById:
				session.principal.kind === "external_agent"
					? session.principal.id
					: (session.actorUserId ?? session.principal.id),
			accessEnvelope: revision.accessEnvelope,
		},
		undefined,
		revision,
		waitUntil ? { lap: () => {}, waitUntil } : undefined,
	);
	if (!result.ok)
		throw createError(ErrorCodes.CONFLICT, "Output revision changed");
	return JsonValueSchema.parse(result);
}
