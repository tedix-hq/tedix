import {
	WorkAttemptRepositorySchema,
	type WorkAttemptRepository,
	type WorkAttemptRepositoryRequest,
} from "@tedix/api-contract/schemas/work-attempts";
import { getWorkAttemptRepositorySource } from "@tedix/db/queries/work-items/attempt-repository";
import type { DbQueryClient } from "@tedix/db/query-client";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	disposeRepositoryHandle,
	type ArtifactsBinding,
} from "./work-artifacts-repository-binding";
import {
	matchesRepositoryReceipt,
	workAttemptRepositoryDescriptionPrefix,
} from "./work-artifacts-repository-description";
import { artifactErrorCode } from "./work-artifacts-repository-errors";

type RepositoryHandle = Pick<ArtifactsRepo, "info"> & Partial<Disposable>;

export interface ProvisionWorkAttemptRepositoryParams {
	db: DbQueryClient;
	orgId: string;
	artifacts: ArtifactsBinding | undefined;
	enabled: boolean;
	request: WorkAttemptRepositoryRequest;
	workItemId: string;
	workItemVersion: number;
	admissionSpecRevision: string;
	admissionId: string;
	attemptId: string;
	observedAt?: string;
}

function repositoryName(params: {
	workItemId: string;
	attemptId: string;
}): string {
	return `work-${params.workItemId.slice(0, 8)}-${params.attemptId}`.toLowerCase();
}

async function recordedForkSource(
	db: DbQueryClient,
	orgId: string,
	name: string,
): Promise<WorkAttemptRepository | null> {
	// The deterministic name contains the Attempt's primary key, so this
	// lookup stays bounded without searching the organization's history.
	const attemptId =
		/^work-[a-f0-9]{8}-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.exec(
			name,
		)?.[1];
	if (!attemptId) return null;
	const attempt = await getWorkAttemptRepositorySource(db, {
		orgId,
		attemptId,
	});
	if (!attempt || repositoryName({ ...attempt, attemptId }) !== name)
		return null;
	const receipt = WorkAttemptRepositorySchema.safeParse(
		attempt.metadata?.repository,
	).data;
	if (
		receipt?.status !== "ready" ||
		!receipt.repositoryId ||
		receipt.repositoryName !== name ||
		receipt.attemptId !== attempt.id ||
		receipt.workItemId !== attempt.workItemId ||
		receipt.admissionId !== attempt.admissionId
	)
		return null;
	return receipt;
}

function unavailable(
	params: ProvisionWorkAttemptRepositoryParams,
	reason: string,
): WorkAttemptRepository {
	return WorkAttemptRepositorySchema.parse({
		version: 1,
		provider: "cloudflare_artifacts",
		status: "unavailable",
		mode: params.request.mode,
		repositoryName: repositoryName(params),
		repositoryId: null,
		remote: null,
		defaultBranch: null,
		sourceRepositoryName:
			params.request.mode === "fork"
				? params.request.sourceRepositoryName
				: null,
		sourceRef: params.request.mode === "fork" ? params.request.sourceRef : null,
		baseRevision: null,
		workItemId: params.workItemId,
		workItemVersion: params.workItemVersion,
		admissionSpecRevision: params.admissionSpecRevision,
		admissionId: params.admissionId,
		attemptId: params.attemptId,
		observedAt: params.observedAt ?? new Date().toISOString(),
		reason,
	});
}

function ready(
	params: ProvisionWorkAttemptRepositoryParams,
	repository: {
		id: string;
		name: string;
		remote: string;
		defaultBranch: string;
	},
	baseRevision: string | null,
): WorkAttemptRepository {
	return WorkAttemptRepositorySchema.parse({
		version: 1,
		provider: "cloudflare_artifacts",
		status: "ready",
		mode: params.request.mode,
		repositoryName: repository.name,
		repositoryId: repository.id,
		remote: repository.remote,
		defaultBranch: repository.defaultBranch,
		sourceRepositoryName:
			params.request.mode === "fork"
				? params.request.sourceRepositoryName
				: null,
		sourceRef: params.request.mode === "fork" ? params.request.sourceRef : null,
		baseRevision,
		workItemId: params.workItemId,
		workItemVersion: params.workItemVersion,
		admissionSpecRevision: params.admissionSpecRevision,
		admissionId: params.admissionId,
		attemptId: params.attemptId,
		observedAt: params.observedAt ?? new Date().toISOString(),
		reason: null,
	});
}

async function existingRepository(
	params: ProvisionWorkAttemptRepositoryParams,
	name: string,
): Promise<WorkAttemptRepository | null> {
	if (!params.artifacts) return null;
	let repository: RepositoryHandle;
	try {
		repository = await params.artifacts.get(name);
	} catch (error) {
		if (artifactErrorCode(error) === "NOT_FOUND") return null;
		throw error;
	}
	try {
		const info = await repository.info();
		const prefix = workAttemptRepositoryDescriptionPrefix(params);
		const forkPrefix =
			params.request.mode === "fork"
				? `${prefix};source:${params.request.sourceRepositoryName};ref:${encodeURIComponent(params.request.sourceRef)};base:`
				: null;
		if (
			(params.request.mode === "create" && info.description !== prefix) ||
			(params.request.mode === "fork" &&
				!info.description?.startsWith(forkPrefix!))
		) {
			return unavailable(
				params,
				"The deterministic repository name is owned by different provenance",
			);
		}
		const baseRevision =
			params.request.mode === "fork"
				? (info.description?.match(/;base:([a-f0-9]{40})$/)?.[1] ?? null)
				: null;
		if (params.request.mode === "fork" && !baseRevision) {
			return unavailable(
				params,
				"The existing fork does not carry an exact base revision",
			);
		}
		return ready(params, info, baseRevision);
	} finally {
		disposeRepositoryHandle(repository);
	}
}

/**
 * Provision one deterministic, isolated Artifacts repository for an admitted
 * Attempt. The initial write token is deliberately discarded: tokens are
 * short-lived capabilities and never belong in D1, logs, or API responses.
 */
export async function provisionWorkAttemptRepository(
	params: ProvisionWorkAttemptRepositoryParams,
): Promise<WorkAttemptRepository> {
	if (!params.enabled) {
		return unavailable(
			params,
			"Work Attempt Artifacts repositories are disabled",
		);
	}
	if (!params.artifacts) {
		return unavailable(params, "Cloudflare Artifacts binding is unavailable");
	}
	const name = repositoryName(params);
	try {
		const prefix = workAttemptRepositoryDescriptionPrefix(params);
		if (params.request.mode === "create") {
			const existing = await existingRepository(params, name);
			if (existing) return existing;
			const created = await params.artifacts.create(name, {
				description: prefix,
				readOnly: false,
				setDefaultBranch: "main",
			});
			return ready(params, created, null);
		}

		const sourceReceipt = await recordedForkSource(
			params.db,
			params.orgId,
			params.request.sourceRepositoryName,
		);
		const sourceUnavailable = "Source Work Attempt repository is unavailable";
		if (!sourceReceipt) return unavailable(params, sourceUnavailable);

		const source = await params.artifacts.get(sourceReceipt.repositoryName);
		try {
			const sourceInfo = await source.info();
			if (!matchesRepositoryReceipt(sourceInfo, sourceReceipt))
				return unavailable(params, sourceUnavailable);
			const existing = await existingRepository(params, name);
			if (existing) return existing;
			if (
				params.request.sourceRef !== "HEAD" &&
				params.request.sourceRef !== sourceInfo.defaultBranch
			) {
				return unavailable(
					params,
					"Artifacts forks can only preserve the source default branch",
				);
			}
			const [head] = await source.log({
				ref: sourceInfo.defaultBranch,
				limit: 1,
			});
			if (!head) {
				return unavailable(
					params,
					`Source ref ${params.request.sourceRef} does not resolve to a commit`,
				);
			}
			if (
				params.request.expectedBaseRevision &&
				params.request.expectedBaseRevision !== head.hash
			) {
				return unavailable(
					params,
					"Source ref changed before repository provisioning",
				);
			}
			const forked = await source.fork(name, {
				description: `${prefix};source:${params.request.sourceRepositoryName};ref:${encodeURIComponent(params.request.sourceRef)};base:${head.hash}`,
				defaultBranchOnly: true,
				readOnly: false,
			});
			return ready(params, forked, head.hash);
		} finally {
			disposeRepositoryHandle(source);
		}
	} catch (error) {
		const code = artifactErrorCode(error);
		console.warn("[work-attempt-repository] provisioning failed", {
			repositoryName: name,
			mode: params.request.mode,
			artifactsCode: code,
			exception: safeExceptionTopology(error),
		});
		return unavailable(
			params,
			code
				? `Cloudflare Artifacts rejected repository provisioning (${code})`
				: "Cloudflare Artifacts repository provisioning failed",
		);
	}
}
