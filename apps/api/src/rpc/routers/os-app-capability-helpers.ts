import { requireSavableText } from "../../lib/savable-text";
import {
	encodeOutputReaderNotice,
	OutputReaderNoticeSchema,
} from "@tedix/api-contract/schemas/output-reader-notice";
import { call as callProcedure } from "@orpc/server";
import { z } from "zod";
import {
	OsOutputContentInputSchema,
	OsOutputPatchSchema,
} from "@tedix/api-contract/schemas/os-output-content";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { keepSuggestions } from "@tedix/api-contract/utils/os-output-input";
import { editableStoredContent } from "../../services/os-output-patch";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import type { verifyWorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import type { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { getOsOutput } from "../../services/workspace-output-storage-reads";
import {
	readFullOutputRevision,
	getOsOutputWithCurrentRevision,
	readStoredOutputRevision,
	saveOutputRevision,
} from "../../services/workspace-output-revisions";
import {
	parseDerivedAccessEnvelope,
	authorizeDerivedOutputSources,
} from "../../services/os-derived-resource-access";
import { resolveGuestAppCapabilityScope } from "../../lib/os-share-app-capability";
import { readGuestAppSlot } from "../../lib/os-share-app-outputs";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { queryDb } from "./workspace-request-context";

type AppSession = Awaited<ReturnType<typeof verifyWorkspaceAppSession>>;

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
		const { ROLE_PERMISSION_GRANTS } =
			await import("@tedix/auth/rbac-definitions");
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
				sub: approved.member.descopeUserId ?? approved.grant.approvedByUserId,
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
				? readFullOutputRevision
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
		if (
			patch.kind === "sheet" &&
			patch.cells.length &&
			(patch.startRow === undefined || patch.startColumn === undefined)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Send the starting row and column when writing cells.",
			);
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
								startRow: patch.startRow ?? 0,
								startColumn: patch.startColumn ?? 0,
								cells: patch.cells,
								choiceList: patch.choiceList,
							},
							{ context: acting },
						);
		return JsonValueSchema.parse(patched);
	}
	const args = z
		.object({
			content: OsOutputContentInputSchema,
			expectedRevision: z.number().int().positive(),
			expectedOutputId: z.uuid().optional(),
			readerNotice: OutputReaderNoticeSchema.optional(),
		})
		.strict()
		.parse(input.args);
	if (args.expectedOutputId && args.expectedOutputId !== output.id)
		throw createError(ErrorCodes.CONFLICT, "Output slot changed");
	if (args.content.kind !== output.kind)
		throw createError(ErrorCodes.BAD_REQUEST, "Output kind mismatch");
	if (
		args.readerNotice &&
		(output.kind !== "document" ||
			envelope.sources.length !== 0 ||
			!memberIsActive ||
			session.principal.kind !== "user" ||
			session.principal.id !== session.actorUserId)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Reader notice requires a signed-in publisher and a document without protected sources",
		);
	const result = await saveOutputRevision(
		queryDb(acting),
		{
			id: crypto.randomUUID(),
			organizationId: scope.organizationId,
			outputId: output.id,
			content: JSON.stringify(
				args.content.kind === "document"
					? keepSuggestions(
							canonicalizeOutputContent(args.content),
							editableStoredContent(revision),
						)
					: canonicalizeOutputContent(args.content),
			),
			expectedRevision: args.expectedRevision,
			...(args.readerNotice && {
				expectedWorkspaceId: scope.workspaceId,
				note: encodeOutputReaderNotice(args.readerNotice),
			}),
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
