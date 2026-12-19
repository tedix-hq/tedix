import {
	canViewKernelTraces,
	DEFAULT_KERNEL_TRACE_LIMIT,
	MAX_SIZED_KERNEL_TRACES,
} from "@tedix/api-contract/schemas/os-kernel-traces";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { kernelHarnessSubjectId } from "@tedix/db/queries/harness-version/subjects";
import {
	clearHarnessSubjectTraceBundleUri,
	recordTraceBundle,
} from "@tedix/db/queries/harness-version/trace-bundles";
import {
	listHarnessSubjectTraceBundles,
	listTraceBundles,
} from "../../services/harness-persistence";
import {
	archiveTraceBundleAfterWrite,
	archiveTraceBundleBody,
	moveTraceBundleBodies,
	traceBundleBodyPlane,
} from "../../services/trace-bundle-archive";
import { moveGadgetCodeBlobs } from "../../services/gadget-code-archive";
import { moveHarnessSubjectTraceBundleBodies } from "../../services/harness-subject-trace-bundle-archive";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { requireTediAccess } from "../tedi-access";
import {
	HARNESS_TEDI_ACCESS,
	requireHarnessVersionAccess,
	requireKernelHarnessSubject,
} from "./harness-access";
import { authed, platformAdmin } from "./harness-implementer";
import {
	KERNEL_TRACE_BUNDLE_FILE_NAMES,
	kernelTraceBundlePrefix,
	kernelTraceBundleRetentionExpiresAt,
} from "./kernel/kernel-trace-bundle-writer";

const MAX_TRACE_FILE_BYTES = 256 * 1024;

async function kernelBundleSize(
	env: BaseContext["env"],
	organizationId: string,
	bundle: { runId: string; bundleUri?: string | null },
): Promise<number | null> {
	const prefix = `${kernelTraceBundlePrefix(organizationId, bundle.runId)}/`;
	if (bundle.bundleUri !== `r2://${env.TEDI_R2_BUCKET_NAME}/${prefix}`)
		return null;
	const { objects } = await env.TEDI_R2_BUCKET.list({
		prefix,
		limit: KERNEL_TRACE_BUNDLE_FILE_NAMES.length,
	});
	const sizes = new Map(objects.map(({ key, size }) => [key, size]));
	let bytes = 0;
	for (const name of KERNEL_TRACE_BUNDLE_FILE_NAMES) {
		const size = sizes.get(`${prefix}${name}`);
		if (size === undefined) return null;
		bytes += size;
	}
	return bytes;
}

async function requireKernelBundle(
	context: BaseContext,
	organizationId: string,
	runId: string,
) {
	if (!isPlatformPrincipal(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Platform admin authority required",
		);
	}
	const bundles = await listHarnessSubjectTraceBundles(
		context.env.TEDI_R2_BUCKET,
		context.db,
		{
			subjectKind: "kernel",
			subjectId: kernelHarnessSubjectId(organizationId),
			runId,
			limit: 1,
		},
	);
	const bundle = bundles[0];
	if (!bundle?.bundleUri) {
		throw createError(ErrorCodes.NOT_FOUND, "Kernel trace bundle not found");
	}
	const bundleUri = bundle.bundleUri;
	const expectedPrefix = kernelTraceBundlePrefix(organizationId, runId);
	if (
		bundleUri !== `r2://${context.env.TEDI_R2_BUCKET_NAME}/${expectedPrefix}/`
	) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Kernel trace bundle URI is invalid",
		);
	}
	return { bundle, bundleUri, expectedPrefix };
}

export const archiveTraceBundleBodyProcedure =
	platformAdmin.archiveTraceBundleBody.handler(async ({ context, input }) => {
		if (!isPlatformPrincipal(context)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Platform admin authority required",
			);
		}
		const receipt = await archiveTraceBundleBody(
			context.db,
			context.env.TEDI_R2_BUCKET,
			input,
		);
		const actor = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId: input.organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "harness.trace_bundle.archived",
			resourceType: "harness_trace_bundle",
			resourceId: receipt.bundleId,
			metadata: {
				...actor.actorMetadata,
				tediId: input.tediId,
				sha256: receipt.sha256,
				bytes: receipt.bytes,
			},
		});
		return receipt;
	});

export const moveTraceBundleBodiesProcedure =
	platformAdmin.moveTraceBundleBodies.handler(async ({ context, input }) => {
		if (!isPlatformPrincipal(context)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Platform admin authority required",
			);
		}
		const move =
			input.table === "harness_subject_trace_bundles"
				? moveHarnessSubjectTraceBundleBodies
				: input.table === "os_gadget_code_blobs"
					? moveGadgetCodeBlobs
					: moveTraceBundleBodies;
		const page = await move(
			context.db,
			input.table === "os_gadget_code_blobs"
				? context.env.R2_BUCKET
				: context.env.TEDI_R2_BUCKET,
			context.env,
			input,
		);
		if (page.changed > 0 || input.action === "parity") {
			const actor = auditActor(context);
			await emitAuditEvent(context.db, {
				organizationId: input.organizationId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action:
					input.action === "archive"
						? "harness.trace_bundle_bodies.archived"
						: input.action === "restore"
							? "harness.trace_bundle_bodies.restored"
							: "harness.trace_bundle_bodies.parity_checked",
				resourceType: "harness_trace_bundle",
				resourceId: input.organizationId,
				metadata: {
					...actor.actorMetadata,
					table: input.table,
					plane: page.plane,
					afterId: input.afterId ?? null,
					rows: page.rows,
					changed: page.changed,
					matched: page.matched,
					unindexed: page.unindexed,
					mismatched: page.mismatched.length,
					missing: page.missing.length,
					conflicts: page.conflicts.length,
					sharedDigest: page.sharedDigest ?? null,
					r2Digest: page.r2Digest ?? null,
					nextAfterId: page.nextAfterId,
				},
			});
		}
		return page;
	});

export const readKernelTraceBundleFileProcedure =
	platformAdmin.readKernelTraceBundleFile.handler(
		async ({ context, input }) => {
			const { bundle, bundleUri, expectedPrefix } = await requireKernelBundle(
				context,
				input.organizationId,
				input.runId,
			);
			const object = await context.env.TEDI_R2_BUCKET.get(
				`${expectedPrefix}/${input.fileName}`,
			);
			if (!object) {
				throw createError(ErrorCodes.NOT_FOUND, "Trace file not found");
			}
			if (object.size > MAX_TRACE_FILE_BYTES) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Trace file exceeds the replay read limit",
				);
			}
			const content = await object.text();
			const actor = auditActor(context);
			await emitAuditEvent(context.db, {
				organizationId: input.organizationId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: "harness.trace_bundle_file.read",
				resourceType: "harness_trace_bundle",
				resourceId: bundle.id,
				metadata: {
					...actor.actorMetadata,
					runId: input.runId,
					fileName: input.fileName,
				},
			});
			return {
				bundleId: bundle.id,
				bundleUri,
				fileName: input.fileName,
				contentType:
					object.httpMetadata?.contentType ?? "application/octet-stream",
				content,
				createdAt: bundle.createdAt,
				retentionExpiresAt: kernelTraceBundleRetentionExpiresAt(
					bundle.createdAt,
				),
			};
		},
	);

export const deleteKernelTraceBundleProcedure =
	platformAdmin.deleteKernelTraceBundle.handler(async ({ context, input }) => {
		const { bundle, expectedPrefix } = await requireKernelBundle(
			context,
			input.organizationId,
			input.runId,
		);
		const deletedKeys = KERNEL_TRACE_BUNDLE_FILE_NAMES.map(
			(fileName) => `${expectedPrefix}/${fileName}`,
		);
		await context.env.TEDI_R2_BUCKET.delete(deletedKeys);
		const deletedAt = new Date().toISOString();
		await clearHarnessSubjectTraceBundleUri(context.db, bundle.id, {
			...bundle.metadata,
			retentionDeletion: { deletedAt, reason: input.reason, deletedKeys },
		});
		const actor = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId: input.organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "harness.trace_bundle.deleted",
			resourceType: "harness_trace_bundle",
			resourceId: bundle.id,
			metadata: {
				...actor.actorMetadata,
				runId: input.runId,
				reason: input.reason,
				deletedKeys,
			},
		});
		return {
			bundleId: bundle.id,
			deletedKeys,
			deletedAt,
			reason: input.reason,
		};
	});

export const recordTraceBundleProcedure = authed.recordTraceBundle
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const { tedi } = await requireHarnessVersionAccess(
			context,
			input.tediId,
			input.harnessVersionId,
		);
		const bundle = {
			...input,
			orgId: tedi.organizationId,
			createdAt: input.createdAt || new Date().toISOString(),
		};
		if (!(await recordTraceBundle(context.db, bundle))) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Trace bundle ownership conflict",
			);
		}
		await archiveTraceBundleAfterWrite(
			context.db,
			context.env.TEDI_R2_BUCKET,
			context.env,
			bundle,
		);
		return { bundle };
	});

export const listTraceBundlesProcedure = authed.listTraceBundles
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const tedi = await requireTediAccess(
			context,
			input.tediId,
			HARNESS_TEDI_ACCESS,
		);
		const bundles = await listTraceBundles(
			context.env.TEDI_R2_BUCKET,
			context.db,
			{
				...input,
				organizationId: tedi.organizationId,
				bodyPlane: traceBundleBodyPlane(context.env, tedi.organizationId),
			},
		);
		return { bundles };
	});

export const listKernelTraceBundlesProcedure = authed.listKernelTraceBundles
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const subject = requireKernelHarnessSubject(context);
		if (input.includeSize && !canViewKernelTraces(context.userRole)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Organization admin access required for kernel trace sizes",
			);
		}
		const bundles = await listHarnessSubjectTraceBundles(
			context.env.TEDI_R2_BUCKET,
			context.db,
			{
				...subject,
				bodyPlane: traceBundleBodyPlane(context.env, context.organizationId),
				runId: input.runId,
				harnessVersionId: input.harnessVersionId,
				limit: input.includeSize
					? Math.min(
							input.limit ?? DEFAULT_KERNEL_TRACE_LIMIT,
							MAX_SIZED_KERNEL_TRACES,
						)
					: input.limit,
			},
		);
		if (!input.includeSize || !context.organizationId) return { bundles };
		const organizationId = context.organizationId;
		return {
			bundles: await Promise.all(
				bundles.map(
					async ({
						id,
						runId,
						createdAt,
						subjectId,
						subjectKind,
						harnessVersionId,
						outcome,
						bundleUri,
					}) => ({
						id,
						runId,
						createdAt,
						subjectId,
						subjectKind,
						harnessVersionId,
						outcome,
						sizeBytes: await kernelBundleSize(context.env, organizationId, {
							runId,
							bundleUri,
						}),
					}),
				),
			),
		};
	});
