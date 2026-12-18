/** Map runtime state and status to the planner's coarse availability token. */
export function deriveAvailability(tedi: {
	runtimeState?: string | null;
	status?: string | null;
}): string {
	if (tedi.runtimeState === "archived" || tedi.status === "error") {
		return "archived";
	}
	if (tedi.runtimeState === "active") return "running";
	return "standby";
}

export function isKernelVisibleTedi(tedi: {
	runtimeState?: string | null;
	status?: string | null;
}): boolean {
	if (tedi.runtimeState === "archived") return false;
	return !["error", "paused", "provisioning"].includes(tedi.status ?? "");
}

/** A warm lease or a configured repository lets a tedi use a workstation. */
export function hasWorkstationCapability(tedi: {
	repoConfig?: { repoUrl?: string | null } | null;
	hasWorkstationLease?: boolean;
}): boolean {
	if (tedi.hasWorkstationLease === true) return true;
	return typeof tedi.repoConfig?.repoUrl === "string"
		? tedi.repoConfig.repoUrl.trim().length > 0
		: false;
}

export function deriveEmbodiedCapability(tedi: {
	repoConfig?: { repoUrl?: string | null } | null;
	hasWorkstationLease?: boolean;
}): boolean {
	return hasWorkstationCapability(tedi);
}
