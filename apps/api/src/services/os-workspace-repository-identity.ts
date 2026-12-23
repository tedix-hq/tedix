import type { ExecutionRequirement } from "@tedix/api-contract/schemas/execution-requirement";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";

export const WORKSPACE_REPOSITORY_EXECUTION_REQUIREMENT: ExecutionRequirement =
	{
		surface: "workstation",
		requiredCapabilities: [
			"repository_read",
			"repository_edit",
			"process",
			"tests",
			"git_network",
		],
		fallbackSurface: null,
		prohibitedSurfaces: ["native", "managed_job"],
		satisfiable: true,
		reason:
			"Workspace repository work is bound to the selected tedi's repository-scoped GitHub App workstation authority",
	};

export interface WorkspaceRepositoryIdentity {
	repositoryId: number;
	fullName: string;
	installationId: number;
}

function positiveSafeInteger(value: unknown): number | null {
	const number =
		typeof value === "number"
			? value
			: typeof value === "string" && /^\d+$/.test(value)
				? Number(value)
				: Number.NaN;
	return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export function workspaceRepositoryIdentity(
	resource: OsWorkspaceResource,
): WorkspaceRepositoryIdentity | null {
	if (
		resource.providerId !== "github" ||
		resource.resourceType !== "repository" ||
		resource.connectionScope !== "tenant"
	) {
		return null;
	}
	const repositoryId = positiveSafeInteger(resource.providerResourceId);
	const installationId = positiveSafeInteger(
		resource.metadata.githubInstallationId,
	);
	const fullName = resource.metadata.githubFullName;
	if (
		!repositoryId ||
		!installationId ||
		typeof fullName !== "string" ||
		!/^[-A-Za-z0-9_.]+\/[-A-Za-z0-9_.]+$/.test(fullName)
	) {
		return null;
	}
	return { repositoryId, fullName, installationId };
}

export function githubFullName(repoUrl: string): string | null {
	try {
		const url = new URL(repoUrl);
		if (
			url.protocol !== "https:" ||
			url.hostname !== "github.com" ||
			url.port ||
			url.username ||
			url.password ||
			url.search ||
			url.hash
		) {
			return null;
		}
		const fullName = url.pathname.replace(/^\//, "").replace(/\/$/, "");
		return /^[-A-Za-z0-9_.]+\/[-A-Za-z0-9_.]+$/.test(fullName)
			? fullName
			: null;
	} catch {
		return null;
	}
}
