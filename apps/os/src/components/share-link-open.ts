import type { Translate } from "@tedix/widget-i18n";
import { isSharePayload } from "@/components/share-payload-checks";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import type { OsShareAccess } from "@tedix/api-contract/schemas/os-share-links";
import { isAppRuntimeManifest } from "@tedix/api-contract/utils/app-runtime";
import {
	type GuestPageState,
	type GuestShare,
	openGuestApp,
} from "@/components/guest-app-state";
import type { SharePayload } from "@/components/shared-resource-page";
import {
	readShareLinkSession,
	storeShareLinkSession,
} from "@/lib/share-link-session";
import { isConnectionFailure, shareRequest } from "@/lib/share-session-refresh";

export type OpenedShare = SharePayload &
	GuestShare & {
		access?: OsShareAccess;
	};

export type Opened = { payload: OpenedShare; sessionToken: string };
export type OpenedPage = Opened & { guest?: GuestPageState; from?: string };
/** An invited link: the guest proves their email before anything is shown. */
export type EmailGate = {
	gate: "email";
	mayAsk: boolean;
	sampleEmail: boolean;
	organization: GuestShare["organization"];
};
/** A public link with a password: nothing is shown until it is entered. */
export type PasswordGate = {
	gate: "password";
	organization: GuestShare["organization"];
};
export type ShareGate = "sign-in" | "archived" | EmailGate | PasswordGate;

function gateOrganization(value: unknown): GuestShare["organization"] {
	const organization = asRecord(value);
	return typeof organization?.name === "string"
		? {
				name: organization.name,
				logoUrl:
					typeof organization.logoUrl === "string"
						? organization.logoUrl
						: null,
				locale:
					typeof organization.locale === "string" ? organization.locale : null,
				copy: guestCopyRecord(organization.copy),
			}
		: null;
}

/** Keeps only the organization's text overrides, keyed by locale. */
function guestCopyRecord(
	value: unknown,
): Record<string, Record<string, string>> {
	return Object.fromEntries(
		Object.entries(asRecord(value) ?? {}).map(([locale, entries]) => [
			locale,
			Object.fromEntries(
				Object.entries(asRecord(entries) ?? {}).filter(
					(entry): entry is [string, string] => typeof entry[1] === "string",
				),
			),
		]),
	);
}

export async function readOpenedShare(
	body: Record<string, unknown>,
): Promise<OpenedShare | "archived"> {
	const payload = await shareRequest("/api/os-shared/session", body);
	if (asRecord(payload)?.ownFile === "archived") return "archived";
	if (!isSharePayload(payload)) throw new Error("Share unavailable");
	return payload;
}

/**
 * A refresh that says the file is `unchanged` carries no body: the page keeps
 * the one it already shows. Anything else is taken as sent.
 */
export function keepShownContent(
	payload: OpenedShare,
	shown: SharePayload["resource"] | undefined,
): OpenedShare {
	const resource = payload.resource as SharePayload["resource"] & {
		revision?: { id?: string; unchanged?: boolean };
	};
	if (
		resource?.type !== "output" ||
		!resource.revision?.unchanged ||
		shown?.type !== "output" ||
		shown.revision.id !== resource.revision.id
	)
		return payload;
	return {
		...payload,
		resource: {
			...resource,
			revision: {
				...shown.revision,
				...resource.revision,
				content: shown.revision.content,
			},
		},
	};
}

/** A runtime app shared to use or edit runs in the guest sandbox, with or without an account. */
export function opensAsGuestApp(payload: SharePayload): boolean {
	const resource = payload.resource;
	return (
		resource.type === "gadget" &&
		(payload.share.effectiveRole === "use" ||
			payload.share.effectiveRole === "edit") &&
		isAppRuntimeManifest(
			resource.revision.manifest.entry
				? { entry: resource.revision.manifest.entry }
				: null,
		)
	);
}

export function subtitle(
	access: OsShareAccess | undefined,
	t: Translate,
): string {
	if (access === "anyone_with_link") return t("share_no_sign_in");
	if (access === "invited") return t("share_with_you_invited");
	if (access) return t("share_with_you_signed_in");
	return t("share_with_you");
}

/**
 * Resume this tab's session for the link, or open the link afresh. A stored
 * session the server refuses is dropped and the link is opened again, so a
 * bookmark keeps working after the session ends.
 */
async function openShareLink(
	id: string,
	preview: boolean,
	previewSession?: string,
): Promise<Opened | ShareGate> {
	const previewOptions = preview ? { preview: true } : {};
	const stored = previewSession ?? readShareLinkSession(id);
	if (stored) {
		try {
			const payload = await readOpenedShare({
				sessionToken: stored,
				...previewOptions,
			});
			if (payload === "archived") return payload;
			return { payload, sessionToken: stored };
		} catch (error) {
			// Without an answer the session may still be good: a guest who proved
			// their email must not need a second code after a lost connection.
			if (isConnectionFailure(error)) throw error;
			// Preview can refuse a session that still works for this person.
			if (!preview) storeShareLinkSession(id, null);
		}
	}
	const payload = await shareRequest("/api/os-shared/open", {
		id,
		...previewOptions,
	});
	// A link that needs a person first answers without its content.
	const gate = asRecord(payload);
	if (gate?.ownFile === "archived") return "archived";
	if (gate?.needsPassword)
		return {
			gate: "password",
			organization: gateOrganization(gate.organization),
		};
	if (gate?.needsEmailCode)
		return {
			gate: "email",
			mayAsk: gate.mayAskForAccess === true,
			sampleEmail: gate.sampleEmail === true,
			organization: gateOrganization(gate.organization),
		};
	if (gate?.needsSignIn) return "sign-in";
	if (!isSharePayload(payload) || !payload.sessionToken)
		throw new Error("Share unavailable");
	if (!preview) storeShareLinkSession(id, payload.sessionToken);
	return { payload, sessionToken: payload.sessionToken };
}

export async function openSharePage(
	id: string,
	preview: boolean,
	previewSession?: string,
): Promise<OpenedPage | ShareGate> {
	const opened = await openShareLink(id, preview, previewSession);
	if (typeof opened === "string" || "gate" in opened) return opened;
	if (preview) opened.payload.canManage = false;
	const { payload, sessionToken } = opened;
	if (opensAsGuestApp(payload))
		return { ...opened, guest: await openGuestApp(payload, sessionToken) };
	const resource = payload.resource;
	if (resource.type !== "workspace") return opened;
	const guestApps = resource.gadgets.filter((app) => app.opensWithoutSignIn);
	const firstApp =
		guestApps.find(
			(app) => app.revision?.manifest.navigation?.workspaceDefault,
		) ?? guestApps[0];
	if (!firstApp) return opened;
	return {
		...opened,
		guest: await openGuestApp(payload, sessionToken, firstApp.id),
		from: resource.workspace.name,
	};
}
