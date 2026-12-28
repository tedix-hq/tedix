export function workstationSourceArtifactRefs(
	refs: readonly string[],
): string[] {
	return Array.from(
		new Set(
			refs.map((ref) => ref.trim()).filter((ref) => ref.startsWith("r2://")),
		),
	);
}

export function resolveWorkstationArtifactScopeRunId(input: {
	kernelRunId?: string | null;
	workItemId?: string | null;
}): string | null {
	const kernelRunId = input.kernelRunId?.trim();
	if (kernelRunId) return kernelRunId;
	const workItemId = input.workItemId?.trim();
	return workItemId ? `work-item:${workItemId}` : null;
}
