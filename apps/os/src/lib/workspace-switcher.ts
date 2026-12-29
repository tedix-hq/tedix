import type {
	DirectorySurface,
	DirectoryWorkspaceRecord,
} from "@tedix/api-contract/contracts/directory";
import { useCallback, useState } from "react";
import { leaveTo } from "@/lib/open-frames";

export function findWorkspaceSurface(
	workspace: DirectoryWorkspaceRecord,
	surface: DirectorySurface,
) {
	return workspace.surfaces.find((entry) => entry.surface === surface) ?? null;
}

export function buildSurfaceSwitchUrl({
	surface,
	workspace,
}: {
	surface: DirectorySurface;
	workspace: DirectoryWorkspaceRecord;
}): string | null {
	const target = findWorkspaceSurface(workspace, surface);
	if (
		!workspace.org.provisionComplete ||
		!target?.provisioned ||
		!target.canonicalUrl
	) {
		return null;
	}
	return surface === "mcp" ? target.canonicalUrl : target.handoffUrl;
}

export function useSurfaceSwitch({
	navigate,
}: {
	navigate?: (url: string) => void;
}) {
	const [switchingTo, setSwitchingTo] = useState<string | null>(null);
	const switchTo = useCallback(
		(
			workspace: DirectoryWorkspaceRecord,
			surface: DirectorySurface,
			_redirectTo = "/",
		) => {
			const url = buildSurfaceSwitchUrl({
				surface,
				workspace,
			});
			if (!url) return false;
			setSwitchingTo(`${workspace.org.organizationId}:${surface}`);
			(navigate ?? leaveTo)(url);
			return true;
		},
		[navigate],
	);
	return { switchingTo, switchTo };
}
