import type { GuestTurnScope } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	getUsableBrowserSignIn,
	keepBrowserSignIn,
	renewBrowserSignInState,
} from "@tedix/db/queries/browser-sign-ins";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { type CdpConnection, connectBrowserSession } from "agents/browser";
import {
	captureSignInState,
	openSignInState,
	sealSignInState,
} from "./browser-sign-in-state";
import type { RuntimeToolAuthorityHost } from "./runtime-tool-authority";
import { attachSignedInPage } from "./signed-in-page";
import { signInSite } from "./signed-in-site";
import { guestSignInPerson } from "./signed-in-site-tool";
import type { WorkspaceCloudBrowser } from "./workspace-cloud-browser-state";

const KEEP_DAYS = 90;

type SignInAnswer =
	| { error: string }
	| { site: string; saved: boolean; tediAllowed: boolean };

function signInOwner(scope: GuestTurnScope, site: string) {
	const person = guestSignInPerson(scope);
	return person
		? { organizationId: scope.organizationId, userId: person.userId, site }
		: null;
}

async function withConnection<T>(
	host: RuntimeToolAuthorityHost,
	sessionId: string,
	run: (cdp: CdpConnection) => Promise<T>,
): Promise<T> {
	const cdp = await connectBrowserSession(host.env.BROWSER, sessionId, {
		timeoutMs: 20_000,
	});
	try {
		return await run(cdp);
	} finally {
		cdp.disconnect();
	}
}

/** What the person could keep from the page that is open now. */
export async function browserSignInOffer(
	host: RuntimeToolAuthorityHost,
	scope: GuestTurnScope,
	stored: WorkspaceCloudBrowser,
): Promise<SignInAnswer> {
	if (stored.owner !== "person")
		return { error: "Take control of the browser first." };
	if (stored.tediHeld !== false)
		return {
			error:
				"A Tedi has used this browser, so its sign-in cannot be kept. Close it, open the site again and sign in yourself.",
		};
	const tab = (
		await host.env.BROWSER.devtools.listTargets(stored.sessionId)
	).find((target) => target.type === "page" && /^https?:/.test(target.url));
	const site = tab ? signInSite(tab.url, host.env) : null;
	const owner = site ? signInOwner(scope, site) : null;
	if (!owner)
		return {
			error:
				"The sign-in for this page cannot be kept. Go to the site you signed in to and try again.",
		};
	const db = coreQueryDb(host.env);
	const now = new Date().toISOString();
	const [saved, allowed] = await Promise.all([
		getUsableBrowserSignIn(db, { ...owner, now }),
		getUsableBrowserSignIn(db, { ...owner, now, tediId: scope.tediId }),
	]);
	return {
		site: owner.site,
		saved: Boolean(saved),
		tediAllowed: Boolean(allowed),
	};
}

/** Whether the sender kept a sign-in to this site and let this tedi use it. */
export async function allowsTediSignIn(
	host: RuntimeToolAuthorityHost,
	scope: GuestTurnScope,
	site: string,
): Promise<boolean> {
	const owner = signInOwner(scope, site);
	return Boolean(
		owner &&
		(await getUsableBrowserSignIn(coreQueryDb(host.env), {
			...owner,
			now: new Date().toISOString(),
			tediId: scope.tediId,
		})),
	);
}

/** Keep the sign-in the person just confirmed. Returns a message on failure. */
export async function keepWorkspaceBrowserSignIn(
	host: RuntimeToolAuthorityHost,
	scope: GuestTurnScope,
	stored: WorkspaceCloudBrowser,
	choice: { site: string; allowTedi: boolean },
): Promise<SignInAnswer> {
	const offer = await browserSignInOffer(host, scope, stored);
	if ("error" in offer) return offer;
	const { site } = offer;
	const owner = signInOwner(scope, site);
	if (!owner || site !== choice.site)
		return { error: `The browser now shows ${site}. Try again.` };
	try {
		const state = await withConnection(host, stored.sessionId, (cdp) =>
			captureSignInState(cdp, site),
		);
		if (!state.cookies.length && !state.localStorage.length)
			return {
				error: `${site} has not signed you in here yet. Sign in and try again.`,
			};
		const now = new Date();
		await keepBrowserSignIn(coreQueryDb(host.env), {
			...owner,
			encryptedState: await sealSignInState(
				host.env.SECRETS_MASTER_KEY,
				owner,
				state,
			),
			now: now.toISOString(),
			expiresAt: new Date(now.getTime() + KEEP_DAYS * 86_400_000).toISOString(),
			tedi: { id: scope.tediId, allowed: choice.allowTedi },
		});
	} catch (error) {
		console.warn("[cloud-browser] sign-in not kept", {
			exception: exceptionTopology(error),
		});
		return { error: "The sign-in could not be kept. Try again." };
	}
	return { site, saved: true, tediAllowed: choice.allowTedi };
}

/**
 * Open the person's own browser already signed in, when they kept a sign-in
 * for this address. Returns the site, or undefined for an ordinary page.
 */
export async function restoreWorkspaceBrowserSignIn(
	host: RuntimeToolAuthorityHost,
	scope: GuestTurnScope,
	sessionId: string,
	url: string,
): Promise<string | undefined> {
	const site = signInSite(url, host.env);
	const owner = site ? signInOwner(scope, site) : null;
	if (!owner) return undefined;
	const saved = await getUsableBrowserSignIn(coreQueryDb(host.env), {
		...owner,
		now: new Date().toISOString(),
	});
	if (!saved) return undefined;
	const state = await openSignInState(
		host.env.SECRETS_MASTER_KEY,
		owner,
		saved.encryptedState,
	);
	await withConnection(host, sessionId, async (cdp) => {
		// The person browses freely, so nothing is held to the site here.
		const page = await attachSignedInPage(cdp, () => true);
		await page.restore(state);
		await cdp.send("Browser.setDownloadBehavior", { behavior: "default" });
		await page.go(url);
	});
	return owner.site;
}

/** Save the cookies the site renewed while the person used their browser. */
export async function renewWorkspaceBrowserSignIn(
	host: RuntimeToolAuthorityHost,
	scope: GuestTurnScope,
	stored: WorkspaceCloudBrowser,
): Promise<void> {
	const owner = stored.signedInSite && signInOwner(scope, stored.signedInSite);
	if (!owner) return;
	const db = coreQueryDb(host.env);
	const saved = await getUsableBrowserSignIn(db, {
		...owner,
		now: new Date().toISOString(),
	});
	if (!saved) return;
	const state = await withConnection(host, stored.sessionId, (cdp) =>
		captureSignInState(cdp, owner.site),
	);
	await renewBrowserSignInState(db, {
		id: saved.id,
		previousState: saved.encryptedState,
		encryptedState: await sealSignInState(
			host.env.SECRETS_MASTER_KEY,
			owner,
			state,
		),
	});
}
