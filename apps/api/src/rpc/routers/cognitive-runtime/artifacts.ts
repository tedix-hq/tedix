import {
	closedGeneralRuns,
	closedTediChats,
	wasAlwaysPersonal,
} from "../../../services/decision-reader";
import { ORPCError } from "@orpc/server";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { fencedOrganizationBucket } from "../../../services/organization-storage-write";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import {
	claimTediArtifact,
	getTediArtifact,
	getTediArtifactClaim,
	listTediArtifacts,
	markTediArtifactPublished,
	TediArtifactOwnershipConflictError,
} from "@tedix/db/queries/cognitive-runtime";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { getOsGadgetExecutionByRunId } from "@tedix/db/queries/os-workspaces/executions";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { auditActor } from "../../audit-helpers";
import { resolveProducer } from "../workspace-request-context";
import { guessBundleContentType } from "../../../lib/artifact-serve";
import {
	inspectArtifactUriOwnership,
	isOwnedArtifactR2Uri,
} from "../../../lib/artifact-uri-ownership";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	authed,
	insertRuntimeEvent,
	isTrustedRuntimeBridgeCaller,
	nowIso,
	requireTediAccess,
} from "./events-policy";
import {
	decodeRuntimeListCursor,
	nextRuntimeEventCursor,
} from "./runtime-event-cursors";
import {
	normalizeArtifact,
	resolveTediRuntimeBackend,
} from "./runtime-event-normalize";
import { sha256Hex } from "@tedix/worker-kit/crypto";

export const listArtifactsRoute = authed.listArtifacts
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const tedi = await requireTediAccess(context, input.tediId);
		const limit = input.limit ?? 100;
		const rows = await listTediArtifacts(context.db, {
			organizationId: tedi.organizationId,
			tediId: input.tediId,
			conversationId: input.conversationId,
			runId: input.runId,
			messageId: input.messageId,
			kind: input.kind,
			name: input.name,
			uris: input.uris,
			before: decodeRuntimeListCursor(input.cursor),
			limit,
		});
		const [closed, closedRuns] = await Promise.all([
			closedTediChats(
				context,
				tedi,
				rows.map((row) => row.conversationId),
				input.forConversationId,
			),
			closedGeneralRuns(context, tedi, rows, input.forConversationId),
		]);
		const open = rows.filter(
			(row) =>
				(!row.conversationId || !closed.has(row.conversationId)) &&
				(!row.runId || !closedRuns.has(row.runId)),
		);
		return {
			artifacts: open.map((row) =>
				normalizeArtifact(row, {
					exposePrivateRuntimeLocation: isTrustedRuntimeBridgeCaller(
						context,
						input.tediId,
					),
				}),
			),
			nextCursor: nextRuntimeEventCursor(rows, limit),
		};
	});

export const getMemoryOwnershipRoute = authed.getMemoryOwnership
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const tedi = await requireTediAccess(context, input.tediId);
		return { alwaysPersonal: await wasAlwaysPersonal(context, tedi) };
	});

export const recordArtifactRoute = authed.recordArtifact
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const tedi = await requireTediAccess(context, input.tediId);
		const artifactId = input.id ?? crypto.randomUUID();
		const preexistingArtifact = await getTediArtifactClaim(
			context.db,
			artifactId,
		);
		if (
			preexistingArtifact &&
			(preexistingArtifact.organizationId !== tedi.organizationId ||
				preexistingArtifact.tediId !== input.tediId)
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Artifact id is already owned by another tedi",
			);
		}
		const claimedProducerHeader = Boolean(
			context.headers?.get("X-Tedix-Skill-Run-Id") ||
			context.headers?.get("X-Tedix-Skill-Id"),
		);
		const producer = resolveProducer(context);
		// Every newly produced runtime artifact is private, including executions
		// that observed zero governed sources. An empty envelope is evidence of no
		// observed reads, never permission to mint a bearer URL. Exact retries of
		// pre-classification artifacts retain their immutable original class.
		const accessClassification =
			preexistingArtifact != null
				? preexistingArtifact.accessClassification
				: ("runtime_private" as const);
		const execution = producer.skillRunId
			? await getOsGadgetExecutionByRunId(context.db, {
					organizationId: tedi.organizationId,
					tediId: input.tediId,
					runId: producer.skillRunId,
				})
			: undefined;
		let verifiedExecution = execution;
		let unverifiableReason: string | null = null;
		if (claimedProducerHeader && !execution) {
			unverifiableReason = "missing_or_ambiguous_execution";
		} else if (claimedProducerHeader && execution) {
			try {
				if (typeof execution.resourceAccessEnvelope !== "string") {
					throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
						message: "missing execution access envelope",
					});
				}
				const parsed = OsDerivedAccessEnvelopeSchema.safeParse(
					JSON.parse(execution.resourceAccessEnvelope),
				);
				if (!parsed.success) {
					verifiedExecution = undefined;
					unverifiableReason = "malformed_execution_access_envelope";
				}
			} catch {
				verifiedExecution = undefined;
				unverifiableReason = "malformed_execution_access_envelope";
			}
		}
		if (claimedProducerHeader && unverifiableReason) {
			const actor = auditActor(context);
			console.warn("[artifact] unverifiable source-derived producer", {
				artifactId,
				organizationId: tedi.organizationId,
				tediId: input.tediId,
				runId: producer.skillRunId,
				reason: unverifiableReason,
			});
			await insertAuditEvent(context.db, {
				organizationId: tedi.organizationId,
				actorType: actor.actorType,
				actorId: actor.actorId,
				action: "artifact.producer_unverifiable",
				resourceType: "tedi_artifact",
				resourceId: artifactId,
				metadata: {
					...actor.actorMetadata,
					reason: unverifiableReason,
					runId: producer.skillRunId,
				},
			});
		}
		if (
			accessClassification === "source_derived" &&
			!input.files?.length &&
			!(typeof input.content === "string" && input.content.length > 0)
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Source-derived artifacts require server-addressed content",
			);
		}
		const runtimeBackend = await resolveTediRuntimeBackend(
			context,
			input.tediId,
		);
		// Publish-with-body: when inline `content` is provided, write it to the
		// tedi deliverable R2 bucket and derive uri/sizeBytes — so this call
		// produces a complete OPENABLE deliverable (served by GET /artifacts/...),
		// not just a registry row pointing at a uri the caller had to write.
		let effectiveUri = input.uri;
		let effectiveSizeBytes = input.sizeBytes;
		let effectiveMetadata = input.metadata;
		let contentDigest: string | null = null;
		let publishBody: (() => Promise<void>) | null = null;
		const rawBucket = context.env.TEDI_R2_BUCKET;
		const bucket = rawBucket
			? fencedOrganizationBucket(rawBucket, tedi.organizationId)
			: undefined;
		if (
			(input.files?.length ||
				(typeof input.content === "string" && input.content.length > 0)) &&
			!bucket
		) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Artifact storage is not configured",
			);
		}
		const decodeBody = (
			content: string,
			encoding: "utf8" | "base64" | undefined,
		): string | Uint8Array =>
			encoding === "base64"
				? Uint8Array.from(atob(content), (c) => c.charCodeAt(0))
				: content;
		const bodyBytes = (body: string | Uint8Array): number =>
			typeof body === "string"
				? new TextEncoder().encode(body).byteLength
				: body.byteLength;
		const bodySha256 = async (body: string | Uint8Array): Promise<string> => {
			const bytes =
				typeof body === "string" ? new TextEncoder().encode(body) : body;
			return await sha256Hex(bytes);
		};
		const verifyStoredBody = async (
			key: string,
			expected: { sha256: string; sizeBytes: number; contentType: string },
		): Promise<void> => {
			if (!bucket)
				throw baseErrorConstructors.SERVICE_UNAVAILABLE({
					message: "Artifact storage is not configured",
				});
			const head = await bucket.head(key);
			if (!head || head.size !== expected.sizeBytes) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Artifact body conflicts with immutable storage",
				);
			}
			const storedType = head.httpMetadata?.contentType;
			if (storedType !== expected.contentType) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Artifact body conflicts with immutable storage",
				);
			}
			const stored = await bucket.get(key);
			if (
				!stored ||
				(await bodySha256(new Uint8Array(await stored.arrayBuffer()))) !==
					expected.sha256
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Artifact body conflicts with immutable storage",
				);
			}
		};
		// Bundle mode: a multi-file deliverable (interactive dashboard / static
		// site). Files land under a content-addressed immutable R2 prefix.
		if (input.files && input.files.length > 0) {
			const bucketName = context.env.TEDI_R2_BUCKET_NAME;
			const normalizePath = (raw: string): string | null => {
				const cleaned = raw.replace(/\\/g, "/").replace(/^\/+/, "").trim();
				if (!cleaned || cleaned.length > 512) return null;
				const segments = cleaned.split("/");
				if (
					segments.some(
						(s) => !s || s === "." || s === ".." || /[^\w.\- ]/.test(s),
					)
				) {
					return null;
				}
				return segments.join("/");
			};
			const entrypoint = normalizePath(input.entrypoint ?? "index.html");
			if (!entrypoint) {
				throw createError(ErrorCodes.BAD_REQUEST, "Invalid entrypoint path");
			}
			const preparedFiles = await Promise.all(
				input.files.map(async (file) => {
					const path = normalizePath(file.path);
					if (!path)
						throw createError(
							ErrorCodes.BAD_REQUEST,
							`Invalid bundle file path: ${file.path}`,
						);
					const body = decodeBody(file.content, file.contentEncoding);
					return {
						path,
						body,
						contentType: file.mimeType ?? guessBundleContentType(path),
						sizeBytes: bodyBytes(body),
						sha256: await bodySha256(body),
					};
				}),
			);
			if (
				new Set(preparedFiles.map((file) => file.path)).size !==
				preparedFiles.length
			) {
				throw createError(ErrorCodes.BAD_REQUEST, "Duplicate bundle file path");
			}
			if (!preparedFiles.some((file) => file.path === entrypoint)) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Bundle entrypoint is missing",
				);
			}
			const totalBytes = preparedFiles.reduce(
				(sum, file) => sum + file.sizeBytes,
				0,
			);
			const contentManifest = preparedFiles
				.map(({ path, sha256, sizeBytes, contentType }) => ({
					path,
					sha256,
					sizeBytes,
					contentType,
				}))
				.sort((a, b) => a.path.localeCompare(b.path));
			contentDigest = await bodySha256(
				JSON.stringify({ version: 1, entrypoint, files: contentManifest }),
			);
			if (bucket) {
				const prefix = `${input.tediId}/artifacts/deliverable/bundle/${contentDigest}/`;
				publishBody = async () => {
					for (const file of preparedFiles) {
						const key = `${prefix}${file.path}`;
						const written = await bucket.put(key, file.body, {
							onlyIf: { etagDoesNotMatch: "*" },
							httpMetadata: {
								contentType: file.contentType,
							},
							customMetadata: {
								tediId: input.tediId,
								producer: "record_artifact",
								sha256: file.sha256,
								sizeBytes: String(file.sizeBytes),
							},
						});
						if (!written) await verifyStoredBody(key, file);
					}
				};
				effectiveUri = `r2://${bucketName}/${prefix}`;
				effectiveSizeBytes = totalBytes;
				effectiveMetadata = {
					...input.metadata,
					bundle: true,
					entrypoint,
					fileCount: input.files.length,
					contentManifest,
				};
			}
		} else if (typeof input.content === "string" && input.content.length > 0) {
			const bucketName = context.env.TEDI_R2_BUCKET_NAME;
			// Names are presentation metadata and commonly repeat (for example every
			// workstation job publishes evidence.json). Scope the object by the
			// canonical artifact id so recording a later artifact cannot overwrite
			// the immutable body referenced by an earlier ledger row.
			const body = decodeBody(input.content, input.contentEncoding);
			contentDigest = await bodySha256(body);
			const contentType = input.mimeType ?? "text/plain; charset=utf-8";
			const representationDigest = await bodySha256(
				`${contentDigest}\0${contentType}`,
			);
			const safeName =
				(input.name.split(/[\\/]/).pop() ?? input.name)
					.trim()
					.replace(/[^A-Za-z0-9._-]+/g, "-")
					.replace(/^-+|-+$/g, "")
					.slice(0, 120) || "deliverable";
			const key = `${input.tediId}/artifacts/deliverable/${contentDigest}/${representationDigest}/${safeName}`;
			if (bucket) {
				// "base64" carries binary formats (PDF, PNG, ...) — decode to raw
				// bytes before writing; "utf8" (default) writes the string as-is.
				publishBody = async () => {
					const written = await bucket.put(key, body, {
						onlyIf: { etagDoesNotMatch: "*" },
						httpMetadata: {
							contentType,
						},
						customMetadata: {
							tediId: input.tediId,
							producer: "record_artifact",
							sha256: contentDigest!,
							sizeBytes: String(bodyBytes(body)),
						},
					});
					if (!written) {
						await verifyStoredBody(key, {
							sha256: contentDigest!,
							sizeBytes: bodyBytes(body),
							contentType,
						});
					}
				};
				effectiveUri = `r2://${bucketName}/${key}`;
				effectiveSizeBytes = bodyBytes(body);
				effectiveMetadata = {
					...input.metadata,
					contentSha256: contentDigest,
				};
			}
		}
		if (
			inspectArtifactUriOwnership({
				uri: effectiveUri,
				organizationId: tedi.organizationId,
				tediId: input.tediId,
			}).kind === "invalid-r2"
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Artifact R2 uri is outside the artifact owner's storage namespace",
			);
		}
		let artifact;
		try {
			const claim = await claimTediArtifact(context.db, {
				id: artifactId,
				organizationId: tedi.organizationId,
				tediId: input.tediId,
				conversationId: input.conversationId,
				runId: input.runId,
				messageId: input.messageId,
				kind: input.kind,
				name: input.name,
				mimeType: input.mimeType,
				uri: effectiveUri,
				sizeBytes: effectiveSizeBytes,
				metadata:
					effectiveMetadata === undefined
						? undefined
						: toJsonRecord(effectiveMetadata),
				createdAt: input.createdAt,
				accessClassification,
				contentDigest,
				producerExecutionId: verifiedExecution?.id ?? null,
				accessEnvelope: verifiedExecution?.resourceAccessEnvelope ?? null,
				publicationState: publishBody ? "pending" : "ready",
			});
			artifact = claim.artifact;
		} catch (error) {
			if (error instanceof TediArtifactOwnershipConflictError) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Artifact id is already owned by another tedi",
				);
			}
			throw error;
		}
		try {
			await publishBody?.();
		} catch (error) {
			if (error instanceof ORPCError) throw error;
			throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
				message: "Artifact body could not be written to storage",
				cause: error,
			});
		}
		if (publishBody) {
			const published = await markTediArtifactPublished(context.db, {
				id: artifactId,
				organizationId: tedi.organizationId,
				tediId: input.tediId,
				contentDigest,
			});
			if (published) artifact = published;
			if (artifact.publicationState !== "ready") {
				throw createError(
					ErrorCodes.CONFLICT,
					"Artifact publication could not be finalized",
				);
			}
		}
		await insertRuntimeEvent(context, {
			organizationId: tedi.organizationId,
			tediId: input.tediId,
			kind: "artifact.created",
			conversationId: input.conversationId,
			runId: input.runId,
			messageId: input.messageId,
			artifactId,
			runtimeBackend,
			payload: {
				artifact: normalizeArtifact(artifact),
			},
			createdAt: nowIso(),
		});
		return {
			artifact: normalizeArtifact(artifact, {
				exposePrivateRuntimeLocation:
					artifact.tediId === input.tediId &&
					isTrustedRuntimeBridgeCaller(context, artifact.tediId),
			}),
		};
	});

export const getArtifactRoute = authed.getArtifact
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const requester = await requireTediAccess(context, input.tediId);
		// Artifact ids are stable and globally unique, while independent Work
		// reviewers are intentionally allowed to inspect evidence produced by a
		// peer tedi in the same organization. Keep the lookup tenant-scoped so an
		// id from another organization is indistinguishable from a missing one.
		const artifact = await getTediArtifact(context.db, {
			organizationId: requester.organizationId,
			artifactId: input.artifactId,
		});
		const closed = artifact
			? await Promise.all([
					closedTediChats(
						context,
						requester,
						[artifact.conversationId],
						input.forConversationId,
					),
					closedGeneralRuns(
						context,
						requester,
						[artifact],
						input.forConversationId,
					),
				])
			: [];
		if (!artifact || closed.some((ids) => ids.size)) {
			throw createError(ErrorCodes.NOT_FOUND, "Tedi artifact not found");
		}
		return {
			artifact: normalizeArtifact(artifact, {
				exposePrivateRuntimeLocation:
					artifact.tediId === input.tediId &&
					isTrustedRuntimeBridgeCaller(context, artifact.tediId),
			}),
		};
	});

export const createArtifactShareLinkRoute = authed.createArtifactShareLink
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const tedi = await requireTediAccess(context, input.tediId);
		const artifact = await getTediArtifact(context.db, {
			...input,
			organizationId: tedi.organizationId,
		});
		const closed = await Promise.all([
			closedTediChats(context, tedi, [artifact?.conversationId]),
			closedGeneralRuns(context, tedi, artifact ? [artifact] : []),
		]);
		if (!artifact || closed.some((ids) => ids.size)) {
			throw createError(ErrorCodes.NOT_FOUND, "Tedi artifact not found");
		}
		// Only reviewed runtime-private releases mint share links; unversioned
		// bearer links were retired.
		if (artifact.accessClassification !== "runtime_private")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Artifact has no active owner release approval",
			);
		const {
			getActiveArtifactReleaseApproval,
			getArtifactRedactionCandidate,
			getArtifactReleaseReviewHead,
		} = await import("@tedix/db/queries/artifact-policy/releases");
		const candidate = await getArtifactRedactionCandidate(context.db, {
			organizationId: artifact.organizationId,
			childArtifactId: artifact.id,
		});
		const head = candidate
			? await getArtifactReleaseReviewHead(context.db, {
					organizationId: artifact.organizationId,
					candidateId: candidate.id,
				})
			: null;
		const approvalId = head?.eventType === "approved" ? head.id : null;
		const digest = artifact.contentDigest;
		const active =
			candidate && approvalId && digest
				? await getActiveArtifactReleaseApproval(context.db, {
						organizationId: artifact.organizationId,
						childArtifactId: artifact.id,
						approvalId,
						childContentDigest: digest,
					})
				: null;
		if (!active)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Artifact has no active owner release approval",
			);
		if (
			!isOwnedArtifactR2Uri({
				uri: artifact.uri,
				organizationId: artifact.organizationId,
				tediId: artifact.tediId,
			})
		)
			throw createError(ErrorCodes.NOT_FOUND, "Artifact body not found");
		const { signArtifactReleaseUrl } =
			await import("../../../lib/artifact-url");
		const { untrustedContentBaseUrl } =
			await import("../../../lib/untrusted-origin");
		const signed = await signArtifactReleaseUrl({
			baseUrl: untrustedContentBaseUrl(context.env, context.env.API_URL),
			secret: context.env.SECRETS_MASTER_KEY,
			tediId: input.tediId,
			artifactId: input.artifactId,
			approvalId: approvalId!,
			contentDigest: digest!,
			nowMs: Date.now(),
			ttlSeconds: input.ttlSeconds,
		});
		return {
			url: signed.url,
			expiresAt: signed.expiresAt,
			artifactId: input.artifactId,
		};
	});
