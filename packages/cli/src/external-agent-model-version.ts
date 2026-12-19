/**
 * Some harnesses (Codex) report a model id but no dated snapshot. Record what
 * is known, marked unpinned, instead of demanding a value the harness cannot
 * give: the model id as served by this exact harness release. It changes when
 * the harness does, so a session never claims a pinned snapshot.
 */
export function unpinnedModelVersion(
	harness: string,
	harnessVersion: string,
	modelId: string,
): string {
	return `unpinned:${modelId}@${harness}/${harnessVersion}`.slice(0, 200);
}
