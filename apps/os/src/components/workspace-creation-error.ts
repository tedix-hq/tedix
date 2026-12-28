import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";

/** A role or workspace grant may change while a creation dialog is open. */
export function workspaceCreationError(error: unknown, fallback?: string) {
	return orpcErrorCode(error) === "FORBIDDEN"
		? "You don’t have permission to create files or apps here. Ask an organization admin for access."
		: errorMessage(error, fallback);
}
