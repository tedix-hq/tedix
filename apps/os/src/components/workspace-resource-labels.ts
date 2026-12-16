import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";

export function availabilityLabel(status?: string) {
	switch (status) {
		case "available":
			return "App connected";
		case "expired_connection":
			return "Reconnect app";
		case "missing_connection":
			return "Connect app";
		case "check_failed":
			return "Could not check connection";
		case "not_executable":
			return "Unavailable";
		default:
			return "Connection not checked";
	}
}

export function readableResourceLabel(value: string) {
	if (value === "github") return "GitHub";
	return value
		.replace(/[_-]+/g, " ")
		.replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function repositoryIdentity(resource: OsWorkspaceResource) {
	const repositoryId = Number(resource.providerResourceId);
	const installationId = Number(resource.metadata.githubInstallationId);
	const fullName = resource.metadata.githubFullName;
	if (
		resource.providerId !== "github" ||
		resource.resourceType !== "repository" ||
		resource.connectionScope !== "tenant" ||
		!Number.isSafeInteger(repositoryId) ||
		repositoryId <= 0 ||
		!Number.isSafeInteger(installationId) ||
		installationId <= 0 ||
		typeof fullName !== "string"
	) {
		return null;
	}
	return { repositoryId, installationId, fullName };
}

export function repoUrlFullName(repoUrl: string) {
	try {
		const url = new URL(repoUrl);
		return url.hostname === "github.com"
			? url.pathname.replace(/^\//, "").replace(/\/$/, "")
			: null;
	} catch {
		return null;
	}
}
