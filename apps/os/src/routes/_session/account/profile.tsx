import { createFileRoute } from "@tanstack/react-router";
import { OsShell } from "@/components/os-shell";
import { ProfilePage } from "@/components/profile-page";
import { useDocumentTitle } from "@/lib/use-document-title";
import { resolveOsTenant } from "@/shared/os-tenant";

export const Route = createFileRoute("/_session/account/profile")({
	component: AccountProfileRoute,
});

function AccountProfileRoute() {
	useDocumentTitle("Your profile");
	const { kind } = resolveOsTenant(window.location.hostname);
	return kind === "tenant" || kind === "local" ? (
		<OsShell workspaceContent={<ProfilePage inSettings />} />
	) : (
		<ProfilePage />
	);
}
