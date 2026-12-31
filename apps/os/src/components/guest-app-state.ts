import { isGuestOpen, isGuestShare } from "@/components/share-payload-checks";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { AppRuntimeGuestNameSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import { adoptShareLinkAddress } from "@/lib/share-link-session";
import { ShareRequestError } from "@/lib/share-session-refresh";

export type GuestOpen = {
	verifiedEmail?: string | null;
	session: string;
	expiresAt: number;
	/** `edit` when the link lets this invited visitor save changes. */
	role: "use" | "edit";
	revisionId: string;
	app: {
		id: string;
		name: string;
		description: string | null;
		workspaceId: string;
		revision: number;
		/** Every browser file of the revision. */
		files: Record<string, string>;
		recordsGuestInput?: boolean;
		settings: Record<string, JsonValue>;
		grants: { slot: string; operations: string[] }[];
	};
};

export type GuestShare = {
	organization?: {
		name: string;
		logoUrl: string | null;
		/** The language the organization publishes to visitors; null when unset. */
		locale?: string | null;
		/** The organization's own `share_*` wording, keyed by locale. */
		copy?: Record<string, Record<string, string>>;
	} | null;
	share: {
		access?: "anyone_with_link" | "organization" | "invited";
		note: string | null;
		policyReason: string | null;
		/** The link's permanent id; an old `#token=` link moves to `/s/<id>`. */
		publicId?: string;
		createdAt?: string;
		/** Who made the link, for the "Shared by <name> · <date>" line. */
		sharedByName?: string | null;
		/** The readable suffix of the link's address. */
		slug?: string;
	};
	/** True when the visitor may manage this link, so the bar offers Share. */
	canManage?: boolean;
	sessionToken?: string;
};

/**
 * `appId` names the app when the link is to a whole workspace; an app link
 * names its own app, so it is absent there.
 */
export type GuestPageState =
	| { status: "loading" }
	| {
			status: "identify";
			app: GuestOpen;
			share: GuestShare;
			sessionToken: string;
			appId?: string;
	  }
	| {
			status: "ready";
			share: GuestShare;
			sessionToken: string;
			app: GuestOpen;
			guestName: string;
			appId?: string;
	  }
	| { status: "unavailable" };

// The guest's name for this tab. A link's session lives under its own id
// (`tedix.os.share.<id>`, see share-link-session.ts); the link secret itself
// never enters storage.
const GUEST_NAME_KEY = "tedix.os.guest.name.v1";

function storedGuestName(): string | null {
	try {
		const name = AppRuntimeGuestNameSchema.safeParse(
			window.sessionStorage.getItem(GUEST_NAME_KEY),
		);
		return name.success ? name.data : null;
	} catch {
		return null;
	}
}

export function forgetGuest(): void {
	try {
		window.sessionStorage.removeItem(GUEST_NAME_KEY);
	} catch {
		/* Nothing was stored. */
	}
}

function postGuestJson(path: string, body: unknown): Promise<Response> {
	const json = JSON.stringify(body);
	return fetch(path, {
		method: "POST",
		credentials: "omit",
		// Let small saves survive navigation. Larger bodies must use a normal
		// fetch because browsers cap in-flight keepalive bodies at 64 KiB.
		keepalive: new TextEncoder().encode(json).byteLength < 60 * 1024,
		headers: { "Content-Type": "application/json" },
		body: json,
	});
}

export async function guestRequest(
	path: string,
	body: unknown,
): Promise<unknown> {
	const response = await postGuestJson(path, body);
	if (!response.ok) throw new ShareRequestError(response.status);
	return response.json();
}

/**
 * Save a visitor's change. A refusal the editor can act on (someone else
 * saved first, or the change does not fit) is thrown with its code and
 * details, as a signed-in save's is; anything else means the link no longer
 * lets this visitor save.
 */
export async function guestSave(body: unknown): Promise<unknown> {
	const response = await postGuestJson("/api/os-shared/app/save", body);
	if (response.ok) return response.json();
	if (response.status === 409 || response.status === 400) {
		let refusal: unknown;
		try {
			refusal = await response.json();
		} catch {
			refusal = {
				code: response.status === 409 ? "CONFLICT" : "BAD_REQUEST",
				message: "This change could not be saved",
			};
		}
		throw refusal;
	}
	throw new Error("This link no longer lets you save changes");
}

export async function requestGuestApp(
	sessionToken: string,
	guestName: string | null,
	appId?: string,
): Promise<GuestOpen> {
	const app = await guestRequest("/api/os-shared/app/open", {
		sessionToken,
		...(guestName === null ? {} : { guestName }),
		...(appId ? { appId } : {}),
	});
	if (!isGuestOpen(app)) throw new Error("Share unavailable");
	return app;
}

/** Open a share session's app, or ask the guest's name first. */
export async function openGuestApp(
	share: GuestShare,
	sessionToken: string,
	appId?: string,
): Promise<GuestPageState> {
	const guestName = storedGuestName();
	const app = await requestGuestApp(sessionToken, guestName, appId);
	if (!guestName && !app.verifiedEmail && app.app.recordsGuestInput)
		return { status: "identify", share, sessionToken, app, appId };
	return {
		status: "ready",
		share,
		sessionToken,
		app,
		guestName: app.verifiedEmail ?? guestName ?? "Guest",
		appId,
	};
}

/** Reopen the app with the name supplied by the visitor. */
export async function identifyGuest(
	state: Extract<GuestPageState, { status: "identify" }>,
	guestName: string,
): Promise<Extract<GuestPageState, { status: "ready" }>> {
	const app = await requestGuestApp(state.sessionToken, guestName, state.appId);
	try {
		window.sessionStorage.setItem(GUEST_NAME_KEY, guestName);
	} catch {
		/* The name remains in memory when storage is blocked. */
	}
	return { ...state, status: "ready", app, guestName };
}

export async function redeemGuestApp(token: string): Promise<GuestPageState> {
	const share = await guestRequest("/api/os-shared/redeem", { token });
	const sessionToken = isGuestShare(share) && share.sessionToken;
	if (!sessionToken) throw new Error("Share unavailable");
	// The permanent link page resumes this session under its own storage key.
	if (share.share.publicId) {
		adoptShareLinkAddress(share.share.publicId, sessionToken, share.share.slug);
		return { status: "loading" };
	}
	return openGuestApp(share, sessionToken);
}
