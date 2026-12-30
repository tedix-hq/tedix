import {
	WorkspaceFileManifestSchema,
	workspaceFileKey,
} from "@tedix/api-contract/schemas/workspace-files";

export async function readWorkspaceFileManifest(
	env: Pick<CloudflareEnv, "SKILL_ARTIFACTS">,
	org: string,
	workspace: string,
	resource: string,
) {
	const key = `${workspaceFileKey(org, workspace, resource)}.json`;
	const object = await env.SKILL_ARTIFACTS.get(key);
	if (!object) return null;
	const stored = await object.json<unknown>().catch((error: unknown) => {
		if (!(error instanceof SyntaxError)) throw error;
		return undefined;
	});
	const parsed = WorkspaceFileManifestSchema.safeParse(stored);
	if (!parsed.success) {
		console.warn("Invalid workspace file manifest", { key });
		return null;
	}
	const manifest = parsed.data;
	if (
		manifest.organizationId !== org ||
		manifest.workspaceId !== workspace ||
		manifest.resourceId !== resource
	)
		return null;
	return manifest;
}
