import { isUuidRouteParam } from "@/lib/route-params";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

/**
 * Some workspaces were created without a name and store their ID as one. An
 * inspector picks from a list, so show a readable label with a short ID that
 * still tells two unnamed workspaces apart.
 */
export function inspectedWorkspaceName(workspace: {
	id: string;
	name: string;
}) {
	const name = sanitizeUntrustedText(workspace.name).trim();
	return name && name !== workspace.id && !isUuidRouteParam(name)
		? name
		: `Unnamed workspace · ${workspace.id.slice(0, 8)}`;
}
