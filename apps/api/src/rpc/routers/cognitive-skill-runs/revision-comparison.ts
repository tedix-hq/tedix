import type { skillWorkflowRevision } from "../cognitive-skill-run-provenance";

type ObservedRevision = Awaited<ReturnType<typeof skillWorkflowRevision>>;

export function groupObservedRevisions(observed: ObservedRevision[]) {
	const unique = new Map<string, ObservedRevision>();
	for (const revision of observed) {
		const key = [
			revision.revision ?? "null",
			revision.workflowSourceSha256 ?? "missing",
			revision.skillDocSha256 ?? "missing",
			revision.workerVersionId ?? "legacy-worker",
			revision.executionCompatibilityHash ?? "legacy-execution-compatibility",
			revision.dispatchShimVersion ?? "legacy-shim",
			revision.compatibilityDate ?? "legacy-compatibility-date",
			revision.dynamicWorkflowsVersion ?? "legacy-dynamic-workflows",
			revision.loaderConfigHash ?? "legacy-loader-config",
			revision.tenantCpuMs ?? "legacy-cpu-limit",
			revision.tenantSubRequests ?? "legacy-subrequest-limit",
		].join(":");
		const current = unique.get(key);
		if (!current) {
			unique.set(key, revision);
			continue;
		}
		current.observedRunCount += 1;
		current.completedCount += revision.completedCount;
		current.failedCount += revision.failedCount;
		current.canceledCount += revision.canceledCount;
		if (
			revision.firstObservedAt &&
			(!current.firstObservedAt ||
				revision.firstObservedAt < current.firstObservedAt)
		) {
			current.firstObservedAt = revision.firstObservedAt;
		}
		if (
			revision.lastObservedAt &&
			(!current.lastObservedAt ||
				revision.lastObservedAt > current.lastObservedAt)
		) {
			current.lastObservedAt = revision.lastObservedAt;
		}
		current.workerVersionId ??= revision.workerVersionId;
		current.workerVersionTag ??= revision.workerVersionTag;
		current.workerVersionTimestamp ??= revision.workerVersionTimestamp;
		current.executionCompatibilityHash ??= revision.executionCompatibilityHash;
		current.dispatchShimVersion ??= revision.dispatchShimVersion;
		current.compatibilityDate ??= revision.compatibilityDate;
		current.dynamicWorkflowsVersion ??= revision.dynamicWorkflowsVersion;
		current.loaderConfigHash ??= revision.loaderConfigHash;
		current.tenantCpuMs ??= revision.tenantCpuMs;
		current.tenantSubRequests ??= revision.tenantSubRequests;
		const existingVariantPaths = new Set(
			current.runtimeVariants.map(
				(variant) => `${variant.runId}:${variant.manifestPath}`,
			),
		);
		for (const variant of revision.runtimeVariants) {
			const path = `${variant.runId}:${variant.manifestPath}`;
			if (!existingVariantPaths.has(path)) {
				current.runtimeVariants.push(variant);
				existingVariantPaths.add(path);
			}
		}
		current.runtimeDriftObserved =
			new Set(
				current.runtimeVariants.map((variant) =>
					JSON.stringify([
						variant.workerVersionId,
						variant.executionCompatibilityHash,
						variant.dispatchShimVersion,
						variant.compatibilityDate,
						variant.dynamicWorkflowsVersion,
						variant.loaderConfigHash,
						variant.tenantCpuMs,
						variant.tenantSubRequests,
					]),
				),
			).size > 1;
		current.runtimeDriftBlocked ||= revision.runtimeDriftBlocked;
	}
	return [...unique.values()];
}

type RevisionSource = {
	workflowSource: string | null;
	skillDoc: string | null;
};

function lineDelta(baseline: string | null, candidate: string | null) {
	if (baseline == null || candidate == null) return null;
	return candidate.split(/\r?\n/).length - baseline.split(/\r?\n/).length;
}

export function diffObservedRevisions(
	baseline: ObservedRevision,
	candidate: ObservedRevision,
	baselineSource: RevisionSource,
	candidateSource: RevisionSource,
) {
	return {
		revisionDelta:
			baseline.revision == null || candidate.revision == null
				? null
				: candidate.revision - baseline.revision,
		workflowSourceChanged:
			baseline.workflowSourceSha256 !== candidate.workflowSourceSha256,
		skillDocChanged: baseline.skillDocSha256 !== candidate.skillDocSha256,
		workerVersionChanged:
			baseline.workerVersionId !== candidate.workerVersionId,
		executionCompatibilityChanged:
			baseline.executionCompatibilityHash !==
			candidate.executionCompatibilityHash,
		compatibilityDateChanged:
			baseline.compatibilityDate !== candidate.compatibilityDate,
		dispatchShimVersionChanged:
			baseline.dispatchShimVersion !== candidate.dispatchShimVersion,
		dynamicWorkflowsVersionChanged:
			baseline.dynamicWorkflowsVersion !== candidate.dynamicWorkflowsVersion,
		loaderConfigChanged:
			baseline.loaderConfigHash !== candidate.loaderConfigHash,
		tenantLimitsChanged:
			baseline.tenantCpuMs !== candidate.tenantCpuMs ||
			baseline.tenantSubRequests !== candidate.tenantSubRequests,
		workflowSourceLineDelta: lineDelta(
			baselineSource.workflowSource,
			candidateSource.workflowSource,
		),
		skillDocLineDelta: lineDelta(
			baselineSource.skillDoc,
			candidateSource.skillDoc,
		),
	};
}
