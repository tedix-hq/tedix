import { useOsOperationalContext } from "@/lib/use-os-preferences";
import type { OsOutputKind } from "@tedix/api-contract/schemas/os-output-content";
import type {
	OsShareAccess,
	OsShareLink,
	OsShareResourceType,
} from "@tedix/api-contract/schemas/os-share-links";
import type { OsShareGuestRefusal } from "@tedix/api-contract/schemas/os-share-open";
import { germanCopy } from "@/shared/os-copy-de";

export const RESOURCE_NOUN: Record<OsShareResourceType, string> = {
	output: "file",
	gadget: "app",
	workspace: "workspace",
	folder: "folder",
};

export type ShareResource =
	| {
			outputId: string;
			outputKind: OsOutputKind;
			currentRevisionId?: string | null;
	  }
	| {
			resourceType: "gadget" | "workspace";
			resourceId: string;
			currentRevisionId?: string | null;
	  }
	| { folder: { workspaceId: string; path: string } };

export function normalizeResource(props: ShareResource): {
	resourceType: OsShareResourceType;
	resourceId: string;
	currentRevisionId: string | null;
	folderPath?: string;
} {
	if ("folder" in props)
		return {
			resourceType: "folder",
			resourceId: props.folder.workspaceId,
			currentRevisionId: null,
			folderPath: props.folder.path,
		};
	if ("outputId" in props) {
		return {
			resourceType: "output",
			resourceId: props.outputId,
			currentRevisionId: props.currentRevisionId ?? null,
		};
	}
	return {
		resourceType: props.resourceType,
		resourceId: props.resourceId,
		currentRevisionId: props.currentRevisionId ?? null,
	};
}

/** Why "Anyone with the link" will not open this app for people without a Tedix account. */
export function guestRefusalText(
	refusal: OsShareGuestRefusal,
	organization: string,
): string {
	if (refusal.reason === "not_runtime_app")
		return `People without a Tedix account can't open this app: it works through Tedix skills and connected accounts, so it needs a sign-in. Choose "People in ${organization}" to share it with your team.`;
	const slot = `"${refusal.slot ?? "a resource"}"`;
	const why =
		refusal.reason === "connection_grant"
			? `it can reach a connected account through ${slot}`
			: `${slot} is not a Tedix Output, or its Output holds data from connected accounts`;
	return `People without a Tedix account can't open this app through a link: ${why}, and Tedix can't check what they may see there. Invite them to the workspace instead, or remove that access from the app.`;
}

/**
 * What an "Anyone with the link" workspace link leaves out, in plain words,
 * or null when it shows everything.
 */
export function workspaceGuestLimitsText(limits: {
	hiddenFiles: number;
	appsNeedingSignIn: number;
}): string | null {
	const parts = [
		limits.hiddenFiles > 0
			? `${limits.hiddenFiles === 1 ? "1 file holds" : `${limits.hiddenFiles} files hold`} data from connected accounts, so it stays hidden`
			: null,
		limits.appsNeedingSignIn > 0
			? `${limits.appsNeedingSignIn === 1 ? "1 app needs" : `${limits.appsNeedingSignIn} apps need`} a sign-in, so people see its name but can't open it`
			: null,
	].filter(Boolean);
	if (parts.length === 0) return null;
	return `People without a Tedix account see this workspace's documents, sheets, slides and apps, read-only. Not everything: ${parts.join("; ")}.`;
}

/** Changing a live link in place is for organization owners and admins. */
export function useCanEditLinkSettings(): boolean {
	const permissions: readonly string[] =
		useOsOperationalContext().data?.authority.permissions ?? [];
	return permissions.includes("os:admin");
}

export function accessLabel(
	access: OsShareAccess,
	organization: string,
): string {
	if (access === "anyone_with_link")
		return germanCopy("Anyone with the link", "Alle mit dem Link");
	if (access === "organization")
		return germanCopy(
			`People in ${organization}`,
			`Mitglieder von ${organization}`,
		);
	return germanCopy("Only people you invite", "Nur eingeladene Personen");
}

export function hasPerPersonFileRoles(share: OsShareLink): boolean {
	return (
		share.resourceType === "output" &&
		share.access === "invited" &&
		share.revisionMode === "living"
	);
}

export function publicShareAttribution(
	name: string | null | undefined,
	organization: string,
) {
	return name ? `Shared by ${name}` : `Shared from ${organization}`;
}

/** The one line under the dialog: what the chosen audience means. */
export function accessHint(
	access: OsShareAccess,
	organization: string,
	publicFileSenderName?: string | null,
): string {
	if (access === "anyone_with_link" && publicFileSenderName !== undefined)
		return germanCopy(
			`Anyone with the link can read this file without signing in, but can’t edit it. They see “${publicShareAttribution(publicFileSenderName, organization)}”. You can’t see who opened it.`,
			`Alle mit dem Link können diese Datei ohne Anmeldung lesen. Sie können sie nicht bearbeiten. Angezeigt wird „Geteilt von ${publicFileSenderName || organization}“. Du siehst nicht, wer den Link geöffnet hat.`,
		);
	if (access === "anyone_with_link")
		return germanCopy(
			"Anyone who has the address can open it, without signing in. You can’t see who opened it.",
			"Alle mit dem Link können ihn ohne Anmeldung öffnen. Du siehst nicht, wer ihn geöffnet hat.",
		);
	if (access === "organization")
		return germanCopy(
			`People in ${organization} open it after signing in with their ${organization} account.`,
			`Mitglieder von ${organization} können den Link öffnen, nachdem sie sich mit ihrem Organisationskonto angemeldet haben.`,
		);
	return germanCopy(
		"Only people you invite can open this link. Colleagues sign in. Guests can use a code sent to their email.",
		"Nur eingeladene Personen können den Link öffnen. Teammitglieder melden sich an. Gäste können einen Code per E-Mail erhalten.",
	);
}
