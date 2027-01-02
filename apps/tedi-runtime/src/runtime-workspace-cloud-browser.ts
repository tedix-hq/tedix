import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { getTediRuntimeApproval } from "@tedix/db/queries/tedi-runtime-bootstrap";
import {
	GuestBrowserViewSchema,
	type GuestTurnScope,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import type {
	WorkspaceCloudBrowserCommand,
	WorkspaceCloudBrowserStatus,
} from "@tedix/api-contract/schemas/workspace-chat-actions";
import { BrowserBudgetExceededError } from "./browser-budget-store-do";
import { browserEgressDecision } from "./browser-egress-policy";
import { type CdpConnection, connectBrowserSession } from "agents/browser";
import type { TediBrowserSession } from "./browser-session";
import {
	decideBrowserTakeoverGate,
	type BrowserTakeoverGate,
} from "./browser-takeover-gate";
import { guestToolsRefusal } from "./guest-turn-refusals";
import { workspaceBrowserSession } from "./runtime-browser-session";
import { browserTakeoverGateKey } from "./runtime-browser-takeover";
import type { RuntimeToolAuthorityHost } from "./runtime-tool-authority";
import {
	allowsTediSignIn,
	browserSignInOffer,
	keepWorkspaceBrowserSignIn,
	renewWorkspaceBrowserSignIn,
	restoreWorkspaceBrowserSignIn,
} from "./workspace-browser-sign-in";
import {
	approvedPreviewKey,
	cloudBrowserStateKey,
	setSharedChatSignIn,
	sharedChatSignIns,
	type WorkspaceCloudBrowser,
	workspaceCloudBrowserKey,
	withWorkspaceCloudBrowser,
} from "./workspace-cloud-browser-state";

const LIVE_VIEW_TTL_MS = 60_000;
/** How long a person's own request waits for the panel's status check. */
const PERSON_WAIT_MS = 5_000;

async function workspaceBrowserView(
	browser: BrowserRun,
	stored: WorkspaceCloudBrowser,
) {
	const pages = (await browser.devtools.listTargets(stored.sessionId)).filter(
		(target) => target.type === "page",
	);
	const tab = stored.presentation
		? pages.find((target) => target.id === stored.presentation?.targetId)
		: (pages.find((target) => /^https?:/.test(target.url)) ?? pages[0]);
	if (!tab || (stored.presentation && !/^https?:/.test(tab.url))) return;
	const readOnly = stored.owner === "tedi" || !!stored.privatePreview;
	const view = await browser.getLiveView(stored.sessionId, {
		targetId: tab.id,
		// "full" always shows the last tab, whichever one it was asked for.
		mode: readOnly && stored.presentation ? "tab" : "full",
		expiresInMs: LIVE_VIEW_TTL_MS,
		...(readOnly && { guardrails: { mode: "readonly" } }),
	});
	if (readOnly && view.options.guardrails?.mode !== "readonly") return;
	return GuestBrowserViewSchema.parse({
		url: view.devtoolsFrontendUrl,
		host: /^https?:/.test(tab.url) ? new URL(tab.url).hostname : "",
	});
}

export async function presentWorkspaceBrowser(
	host: RuntimeToolAuthorityHost,
	key: string,
	session: TediBrowserSession,
	targetId: string,
) {
	const sessionId = await session.currentSessionId();
	if (!sessionId) return;
	const revision = crypto.randomUUID();
	const stored: WorkspaceCloudBrowser = {
		sessionId,
		signature: session.signature,
		revision,
		owner: "tedi",
		tediHeld: true,
		presentation: { targetId, revision },
	};
	if (!(await workspaceBrowserView(host.env.BROWSER, stored))) return;
	const previous = await host.ctx.storage.get<WorkspaceCloudBrowser>(
		cloudBrowserStateKey(key),
	);
	await host.ctx.storage.put(cloudBrowserStateKey(key), stored);
	// Only a page the person never took over is closed; theirs stays open.
	if (
		previous?.sessionId === sessionId &&
		previous.presentation &&
		previous.presentation.targetId !== targetId &&
		previous.presentation.revision === previous.revision
	)
		await host.env.BROWSER.devtools
			.closeTarget(sessionId, previous.presentation.targetId)
			.catch((error: unknown) =>
				console.warn("[cloud-browser] replaced page not closed", {
					exception: exceptionTopology(error),
				}),
			);
	// The panel shows an open draft first, so the new page takes its place.
	const previewKey = approvedPreviewKey(key);
	if (await host.ctx.storage.get(cloudBrowserStateKey(previewKey)))
		await closeApprovedPreview(
			host,
			previewKey,
			workspaceBrowserSession(host, previewKey),
		).catch((error: unknown) =>
			console.warn("[cloud-browser] replaced draft preview not closed", {
				exception: exceptionTopology(error),
			}),
		);
	return revision;
}

async function closeApprovedPreview(
	host: RuntimeToolAuthorityHost,
	previewKey: string,
	session: TediBrowserSession,
) {
	// Forgotten first: a draft that failed to close must not stay in front.
	await host.ctx.storage.delete(cloudBrowserStateKey(previewKey));
	await session.close("operator_end");
}

export async function activeWorkspaceCloudBrowser(
	host: RuntimeToolAuthorityHost,
	key: string,
	session: TediBrowserSession,
) {
	const stored = await host.ctx.storage.get<WorkspaceCloudBrowser>(
		cloudBrowserStateKey(key),
	);
	if (!stored) return;
	if (
		stored.signature !== session.signature ||
		(await session.currentSessionId()) !== stored.sessionId
	) {
		await session.close("egress_changed");
		await host.ctx.storage.delete([
			cloudBrowserStateKey(key),
			browserTakeoverGateKey(key),
		]);
		return;
	}
	return stored;
}

async function startCloudBrowser(
	host: RuntimeToolAuthorityHost,
	key: string,
	session: TediBrowserSession,
	url: string,
	scope: GuestTurnScope,
	preview?: WorkspaceCloudBrowser["privatePreview"],
): Promise<WorkspaceCloudBrowser> {
	const address = new URL(url);
	if (
		address.username ||
		address.password ||
		browserEgressDecision(url, host.browserHostnamePolicies()).decision ===
			"deny" ||
		session.executeEgress
	) {
		throw new Error(
			"The browser's hostname policy does not allow this session.",
		);
	}
	try {
		host
			.getBrowserBudgetStore()
			.consume(host.state.budgets?.browserBudgetDaily ?? 50);
	} catch (error) {
		if (error instanceof BrowserBudgetExceededError)
			throw new Error("This tedi has no cloud browser calls left today.");
		throw error;
	}
	const launch = workspaceBrowserSession(host, key, undefined, true);
	try {
		const open = launch.tools.browser_open?.execute;
		if (!open) throw new Error("Browser launch is unavailable");
		const opened = await open({ url } as never, {
			toolCallId: "person-browser-open",
			messages: [],
			context: {},
		});
		const sessionId = await launch.currentSessionId();
		if (!sessionId) throw new Error("Browser session is unavailable");
		// A new session already has an empty tab, and opening adds another.
		// Live View can show the empty one, so only the opened page stays.
		const { devtools } = host.env.BROWSER;
		const tabs = await devtools.listTargets(sessionId);
		await Promise.all(
			tabs
				.filter((tab) => tab.type === "page" && tab.url === "about:blank")
				.map((tab) => devtools.closeTarget(sessionId, tab.id)),
		);
		const stored: WorkspaceCloudBrowser = {
			sessionId,
			signature: launch.signature,
			revision: crypto.randomUUID(),
			owner: "person",
			tediHeld: false,
		};
		if (preview) {
			const target = tabs.find(
				(tab) =>
					tab.type === "page" &&
					isRecord(opened) &&
					tab.id === opened.tabId &&
					URL.parse(tab.url)?.origin === address.origin,
			);
			if (!target || preview.expiresAt <= Date.now())
				throw new Error("The approved draft preview could not open.");
			stored.privatePreview = preview;
			stored.presentation = { targetId: target.id, revision: stored.revision };
			if (!(await workspaceBrowserView(host.env.BROWSER, stored)))
				throw new Error("The approved draft preview could not be shown.");
		} else {
			const signedInSite = await restoreWorkspaceBrowserSignIn(
				host,
				scope,
				sessionId,
				url,
			);
			if (signedInSite) stored.signedInSite = signedInSite;
		}
		await host.ctx.storage.put(cloudBrowserStateKey(key), stored);
		return stored;
	} catch (error) {
		console.warn("[cloud-browser] person-started browser did not open", {
			exception: exceptionTopology(error),
		});
		await launch.close("operator_end");
		throw new Error("The cloud browser could not open this address.");
	}
}

/**
 * Size the page a tedi is using to the panel of the person watching it. The
 * Live View cuts off a page wider than its room. Only the window changes: the
 * page is not reloaded, keeps what was typed, and the tedi keeps control.
 */
export async function sizeTediPage(
	cdp: Pick<CdpConnection, "send" | "attachToTarget">,
	size: { width: number; height: number },
	targetId?: string,
) {
	const { targetInfos } = await cdp.send("Target.getTargets", {});
	const pages = targetInfos.filter((target) => target.type === "page");
	const tab = targetId
		? pages.find((target) => target.targetId === targetId)
		: (pages.find((target) => /^https?:/.test(target.url)) ?? pages[0]);
	if (!tab) return;
	const { windowId, bounds } = await cdp.send("Browser.getWindowForTarget", {
		targetId: tab.targetId,
	});
	const page = await cdp.attachToTarget(tab.targetId);
	const { cssLayoutViewport } = await cdp.send(
		"Page.getLayoutMetrics",
		{},
		{ sessionId: page },
	);
	const width = size.width - cssLayoutViewport.clientWidth;
	const height = size.height - cssLayoutViewport.clientHeight;
	if (
		(!width && !height) ||
		bounds.width === undefined ||
		bounds.height === undefined
	)
		return;
	// The window is larger than its page by the browser's own frame.
	await cdp.send("Browser.setWindowBounds", {
		windowId,
		bounds: { width: bounds.width + width, height: bounds.height + height },
	});
}

/** Turn the wheel over the middle of the shown page. Nothing is clicked. */
export async function scrollShownPage(
	cdp: Pick<CdpConnection, "send" | "attachToTarget">,
	deltaY: number,
	targetId?: string,
) {
	const { targetInfos } = await cdp.send("Target.getTargets", {});
	const pages = targetInfos.filter((target) => target.type === "page");
	const tab = targetId
		? pages.find((target) => target.targetId === targetId)
		: (pages.find((target) => /^https?:/.test(target.url)) ?? pages[0]);
	if (!tab) return;
	const sessionId = await cdp.attachToTarget(tab.targetId);
	const { cssLayoutViewport } = await cdp.send(
		"Page.getLayoutMetrics",
		{},
		{ sessionId },
	);
	await cdp.send(
		"Input.dispatchMouseEvent",
		{
			type: "mouseWheel",
			x: Math.round(cssLayoutViewport.clientWidth / 2),
			y: Math.round(cssLayoutViewport.clientHeight / 2),
			deltaX: 0,
			deltaY,
		},
		{ sessionId },
	);
}

/** A read-only Live View takes no input, so a watching person scrolls here. */
async function scrollWatchedPage(
	host: RuntimeToolAuthorityHost,
	stored: WorkspaceCloudBrowser,
	deltaY: number,
) {
	const cdp = await connectBrowserSession(host.env.BROWSER, stored.sessionId, {
		timeoutMs: 10_000,
	});
	try {
		await scrollShownPage(cdp, deltaY, stored.presentation?.targetId);
	} catch (error) {
		console.warn("[cloud-browser] watched page not scrolled", {
			exception: exceptionTopology(error),
		});
	} finally {
		cdp.disconnect();
	}
}

async function fitWatchedPage(
	host: RuntimeToolAuthorityHost,
	stored: WorkspaceCloudBrowser,
	size: { width: number; height: number },
) {
	const cdp = await connectBrowserSession(host.env.BROWSER, stored.sessionId, {
		timeoutMs: 10_000,
	});
	try {
		await sizeTediPage(cdp, size, stored.presentation?.targetId);
	} catch (error) {
		console.warn("[cloud-browser] page not sized to the panel", {
			exception: exceptionTopology(error),
		});
	} finally {
		cdp.disconnect();
	}
}

async function approvedPreviewBrowser(
	host: RuntimeToolAuthorityHost,
	scope: GuestTurnScope,
	chatKey: string,
	command: WorkspaceCloudBrowserCommand,
): Promise<WorkspaceCloudBrowserStatus | undefined> {
	const key = approvedPreviewKey(chatKey);
	const session = workspaceBrowserSession(host, key);
	let stored = await activeWorkspaceCloudBrowser(host, key, session);
	if (
		stored &&
		(!stored.privatePreview || stored.privatePreview.expiresAt <= Date.now())
	) {
		await closeApprovedPreview(host, key, session);
		stored = undefined;
	}
	if (command.type === "approved_preview") {
		if (stored?.privatePreview?.approvalId !== command.approvalId) {
			if (command.expiresAt <= Date.now())
				return {
					state: "error",
					message: "The approved draft preview expired.",
				};
			await closeApprovedPreview(host, key, session);
			stored = await startCloudBrowser(host, key, session, command.url, scope, {
				approvalId: command.approvalId,
				expiresAt: command.expiresAt,
			});
		}
	}
	if (!stored) return;
	if (command.type === "close" && command.revision === stored.revision) {
		await closeApprovedPreview(host, key, session);
		return { state: "closed" };
	}
	const scrolls =
		command.type === "scroll" && command.revision === stored.revision;
	if (
		command.type !== "approved_preview" &&
		command.type !== "status" &&
		!scrolls
	)
		return {
			state: "error",
			message: "This draft preview is read-only. Close it to use the browser.",
		};
	const status = {
		state: "person" as const,
		privatePreview: true as const,
		revision: stored.revision,
		presentationRevision: stored.presentation?.revision,
	};
	if (command.type === "scroll")
		await scrollWatchedPage(host, stored, command.deltaY);
	if (command.type !== "status") return status;
	if (command.fit) await fitWatchedPage(host, stored, command.fit);
	if (!command.connect || command.viewRevision === stored.revision)
		return status;
	const view = await workspaceBrowserView(host.env.BROWSER, stored);
	return { ...status, ...(view && { view }) };
}

export async function workspaceCloudBrowser(
	host: RuntimeToolAuthorityHost,
	scope: GuestTurnScope,
	command: WorkspaceCloudBrowserCommand,
): Promise<WorkspaceCloudBrowserStatus> {
	// The browser belongs to the sender alone, also in a chat others can open.
	if (guestToolsRefusal(scope))
		return {
			state: "error",
			message: "You cannot use a cloud browser with this tedi in this chat.",
		};
	const key = workspaceCloudBrowserKey(scope);
	return withWorkspaceCloudBrowser<WorkspaceCloudBrowserStatus>(
		host.ctx.storage,
		key,
		{ state: "busy" },
		async () => {
			await host.ensureIdentity({
				tediId: scope.tediId,
				orgId: scope.organizationId,
			});
			const preview = await approvedPreviewBrowser(host, scope, key, command);
			if (preview) return preview;
			if (command.type === "approved_preview")
				return {
					state: "error",
					message: "The approved draft preview is unavailable.",
				};
			const session = workspaceBrowserSession(host, key);
			let stored = await activeWorkspaceCloudBrowser(host, key, session);
			if (!stored) {
				if (command.type !== "open") return { state: "closed" };
				try {
					stored = await startCloudBrowser(
						host,
						key,
						session,
						command.url,
						scope,
					);
				} catch (error) {
					return {
						state: "error",
						message:
							error instanceof Error
								? error.message
								: "The cloud browser could not open.",
					};
				}
			}

			const gateKey = browserTakeoverGateKey(key);
			const gate = await host.ctx.storage.get<BrowserTakeoverGate>(gateKey);
			let approvalId: string | undefined;
			if (gate?.sessionId === stored.sessionId) {
				const row = await getTediRuntimeApproval(
					coreQueryDb(host.env),
					gate.approvalRequestId,
				);
				const decision = decideBrowserTakeoverGate({
					gate,
					row,
					tediId: scope.tediId,
					orgId: scope.organizationId,
				});
				if (decision.action === "wait") approvalId = gate.approvalRequestId;
			}

			let signIn: Extract<
				WorkspaceCloudBrowserStatus,
				{ state: "person" | "tedi" }
			>["signIn"];
			if ("revision" in command) {
				if (command.revision !== stored.revision)
					return {
						state: "error",
						message: "Browser control changed. Try again.",
					};
				if (command.type === "close") {
					await renewWorkspaceBrowserSignIn(host, scope, stored).catch(
						(error: unknown) =>
							console.warn("[cloud-browser] kept sign-in not refreshed", {
								exception: exceptionTopology(error),
							}),
					);
					await session.close("operator_end");
					await host.ctx.storage.delete([cloudBrowserStateKey(key), gateKey]);
					return { state: "closed" };
				}
				if (command.type === "give" && approvalId)
					return {
						state: "error",
						message: "Approve the browser handoff before returning control.",
					};
				if (command.type === "give" && stored.signedInSite)
					return {
						state: "error",
						message: `This browser holds your sign-in to ${stored.signedInSite}, so a Tedi cannot take it over. Ask the Tedi in the chat to open ${stored.signedInSite} instead.`,
					};
				if (command.type === "scroll") {
					// A person in control scrolls in the Live View itself.
					if (stored.owner === "tedi")
						await scrollWatchedPage(host, stored, command.deltaY);
				} else if (command.type === "sign_in") {
					const offer = await browserSignInOffer(host, scope, stored);
					if ("error" in offer) return { state: "error", message: offer.error };
					signIn = offer;
				} else if (command.type === "keep") {
					const kept = await keepWorkspaceBrowserSignIn(
						host,
						scope,
						stored,
						command,
					);
					if ("error" in kept) return { state: "error", message: kept.error };
					signIn = kept;
					stored = { ...stored, signedInSite: kept.site };
				} else if (command.type === "chat_use") {
					if (
						!scope.othersCanOpen ||
						!scope.senderUserId ||
						command.site !== stored.signedInSite
					)
						return {
							state: "error",
							message: "Open the site you kept a sign-in for, then try again.",
						};
					if (
						command.allow &&
						!(await allowsTediSignIn(host, scope, command.site))
					)
						return {
							state: "error",
							message: `Choose Change and turn on "Let this Tedi use it" for ${command.site} first.`,
						};
					await setSharedChatSignIn(
						host.ctx.storage,
						scope.senderUserId,
						scope,
						command.site,
						command.allow,
					);
				} else {
					const owner = command.type === "take" ? "person" : "tedi";
					stored = {
						...stored,
						revision: crypto.randomUUID(),
						owner,
						tediHeld: owner === "tedi" || stored.tediHeld,
					};
				}
				await host.ctx.storage.put(cloudBrowserStateKey(key), stored);
			}

			const signInAllowed =
				scope.othersCanOpen && scope.senderUserId && stored.signedInSite
					? (
							await sharedChatSignIns(
								host.ctx.storage,
								scope.senderUserId,
								scope,
							)
						).has(stored.signedInSite)
					: false;
			const status = {
				state: stored.owner,
				revision: stored.revision,
				...(stored.presentation && {
					presentationRevision: stored.presentation.revision,
				}),
				...(approvalId && { approvalId }),
				...(stored.signedInSite && { signedInSite: stored.signedInSite }),
				...(signIn && { signIn }),
				...(scope.othersCanOpen && { sharedChat: { signInAllowed } }),
			};
			if (command.type === "status" && command.fit && stored.owner === "tedi")
				await fitWatchedPage(host, stored, command.fit);
			if (
				command.type !== "status" ||
				!command.connect ||
				command.viewRevision === stored.revision
			)
				return status;
			const view = await workspaceBrowserView(host.env.BROWSER, stored);
			return { ...status, ...(view && { view }) };
		},
		command.type === "status" && !command.fit ? 0 : PERSON_WAIT_MS,
	);
}
