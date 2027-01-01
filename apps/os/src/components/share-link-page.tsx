import { guestCopy } from "@/components/guest-app-copy";
import type { GuestShare } from "@/components/guest-app-state";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { GuestAppScreen } from "@/components/guest-app-screen";
import {
	type GuestPageState,
	openGuestApp,
} from "@/components/guest-app-state";
import { LoadingArea } from "@/components/loading-area";
import { ShareEmailForm } from "@/components/share-email-form";
import { SharePasswordForm } from "@/components/share-password-form";
import {
	type EmailGate,
	type PasswordGate,
	keepShownContent,
	type Opened,
	type OpenedPage,
	openSharePage,
	readOpenedShare,
	type ShareGate,
} from "@/components/share-link-open";
import {
	ShareArchivedFileScreen,
	ShareConnectionLostScreen,
	ShareOpeningScreen,
	SharePreviewUnavailable,
	ShareUnavailableScreen,
} from "@/components/share-link-status";
import { followDeviceTheme } from "@/lib/theme";
import {
	isShareLinkId,
	shareLinkPath,
	storeShareLinkSession,
} from "@/lib/share-link-session";
import {
	isConnectionFailure,
	pollShareSession,
	shareRequest,
} from "@/lib/share-session-refresh";

// App links do not need the file viewers or workspace sharing controls.
const SharedResourceView = lazy(() =>
	import("@/components/shared-resource-page").then((module) => ({
		default: module.SharedResourceView,
	})),
);

type PageState =
	| { status: "loading" }
	| {
			status: "email";
			mayAsk: boolean;
			sampleEmail: boolean;
			organization: EmailGate["organization"];
	  }
	| { status: "password"; organization: PasswordGate["organization"] }
	| { status: "not-invited" }
	| { status: "archived" }
	| { status: "connection-lost"; organization?: GuestShare["organization"] }
	| { status: "unavailable"; signedIn: boolean }
	| {
			status: "guest";
			guest: GuestPageState;
			/** The shared workspace this app was opened from. */
			from?: string;
	  }
	| ({ status: "ready" } & Opened);

/** Back from sign-in: the page must not send the visitor round again. */
const SIGN_IN_PARAM = "sign-in";

/**
 * `/s/<id>` on the organization's own host: one permanent address for a
 * shared app, workspace or file. Links for anyone open without an account;
 * invited links ask for an email code; organization links ask for sign-in.
 */
export function ShareLinkPage({
	id,
	back,
	preview = false,
}: {
	id: string;
	/** Set when the person came here from another Tedix page. */
	back?: () => void;
	/**
	 * Shown inside the workspace to the person sharing. The link is opened the
	 * way a recipient opens it, so every read uses the link's access, and the
	 * address bar, the theme and the Share button are left alone.
	 */
	preview?: boolean;
}) {
	const [state, setState] = useState<PageState>({ status: "loading" });
	const [verification, setVerification] = useState(0);
	const previewSession = useRef<{ id: string; token: string } | null>(null);
	const appInput = useRef<{ id: string; value: string } | null>(null);
	// Share redemption and app opening must run together through effect replay.
	const opening = useRef<{
		id: string;
		promise: Promise<OpenedPage | ShareGate>;
	} | null>(null);
	// Who the open link belongs to, so a lost connection keeps their language.
	// A dead link forgets it: a refusal names no one.
	const known = useRef<{
		id: string;
		organization: GuestShare["organization"];
	} | null>(null);
	// The latest opened share, so an app opened from a workspace can go back.
	const lastReady = useRef<Opened | null>(null);
	const showReady = (opened: Opened) => {
		lastReady.current = opened;
		setState((current) =>
			current.status === "guest" ? current : { status: "ready", ...opened },
		);
	};

	useEffect(() => (preview ? undefined : followDeviceTheme()), [preview]);

	// Back from an app returns to the workspace it was opened from.
	useEffect(() => {
		const onPopState = () => {
			const ready = lastReady.current;
			if (ready) setState({ status: "ready", ...ready });
		};
		window.addEventListener("popstate", onPopState);
		return () => window.removeEventListener("popstate", onPopState);
	}, []);

	/** One of a shared workspace's apps, in the guest sandbox, with Back. */
	const openWorkspaceApp = async (appId: string) => {
		const ready = lastReady.current;
		if (!ready) return;
		const from =
			ready.payload.resource.type === "workspace"
				? ready.payload.resource.workspace.name
				: "the workspace";
		try {
			const guest = await openGuestApp(
				ready.payload,
				ready.sessionToken,
				appId,
			);
			if (!preview) window.history.pushState({ shareApp: appId }, "");
			setState({ status: "guest", guest, from });
		} catch {
			// The app stopped running for guests since the list was read; the
			// next refresh shows it as needing sign-in.
		}
	};

	useEffect(() => {
		if (!isShareLinkId(id)) {
			setState({ status: "unavailable", signedIn: false });
			return;
		}
		const url = new URL(window.location.href);
		const backFromSignIn = !preview && url.searchParams.has(SIGN_IN_PARAM);
		if (!preview && url.hash) {
			const value = new URLSearchParams(url.hash.slice(1)).get("appInput");
			appInput.current = value && value.length <= 256 ? { id, value } : null;
		}
		if (!preview && (backFromSignIn || url.hash))
			window.history.replaceState(window.history.state, "", url.pathname);
		// A dead or locked link must not leave the shared title in the address.
		const forgetTitle = () => {
			const path = shareLinkPath(id) + window.location.search;
			if (!preview && window.location.pathname.startsWith(`/s/${id}/`))
				window.history.replaceState(window.history.state, "", path);
		};
		let alive = true;
		let stopRefreshing: (() => void) | undefined;
		const showArchived = () => {
			stopRefreshing?.();
			opening.current = null;
			lastReady.current = null;
			storeShareLinkSession(id, null);
			setState({ status: "archived" });
		};
		const fail = (error?: unknown) => {
			if (!alive) return;
			if (!preview && isConnectionFailure(error)) {
				// The session is kept: only the server can say the link ended.
				lastReady.current = null;
				setState({
					status: "connection-lost",
					organization:
						known.current?.id === id ? known.current.organization : null,
				});
				return;
			}
			known.current = null;
			if (!preview) storeShareLinkSession(id, null);
			lastReady.current = null;
			forgetTitle();
			setState({ status: "unavailable", signedIn: backFromSignIn });
		};
		if (opening.current?.id !== id)
			opening.current = {
				id,
				promise: openSharePage(
					id,
					preview,
					previewSession.current?.id === id
						? previewSession.current.token
						: undefined,
				),
			};
		opening.current.promise
			.then((result) => {
				if (!alive) return;
				if (result === "archived") {
					showArchived();
					return;
				}
				if (result === "sign-in") {
					opening.current = null;
					// Signed in and still refused: this account is not on the link.
					if (backFromSignIn || preview) fail();
					else window.location.assign(`${shareLinkPath(id)}?${SIGN_IN_PARAM}`);
					return;
				}
				if ("gate" in result) {
					opening.current = null;
					known.current = { id, organization: result.organization };
					if (result.gate === "password") {
						forgetTitle();
						setState({
							status: "password",
							organization: result.organization,
						});
						return;
					}
					setState(
						preview && !result.sampleEmail
							? { status: "not-invited" }
							: {
									status: "email",
									mayAsk: result.mayAsk,
									sampleEmail: result.sampleEmail,
									organization: result.organization,
								},
					);
					return;
				}
				const { guest, from, ...opened } = result;
				known.current = { id, organization: opened.payload.organization };
				if (guest) setState({ status: "guest", guest, from });
				else setState({ status: "ready", ...opened });
				if (guest && from === undefined) {
					// The app keeps running through a lost connection, so nothing
					// typed in it is lost, and closes when the link ends.
					stopRefreshing = pollShareSession(
						async () => {
							try {
								await shareRequest("/api/os-shared/session", {
									sessionToken: opened.sessionToken,
									...(preview ? { preview: true } : {}),
								});
							} catch (error) {
								if (!isConnectionFailure(error)) throw error;
							}
						},
						() => {},
						fail,
					);
					return;
				}
				lastReady.current = opened;
				// The readable suffix makes the permanent address tell people what
				// it opens; only the id resolves it.
				const slug = opened.payload.share?.slug;
				if (!preview && slug) {
					const path = shareLinkPath(id, slug) + window.location.search;
					if (window.location.href !== new URL(path, url.origin).href)
						window.history.replaceState(window.history.state, "", path);
				}
				// Every read is rechecked, so turning the link off or narrowing
				// it reaches an open page within seconds.
				stopRefreshing = pollShareSession(
					async () => {
						const shown = lastReady.current?.payload.resource;
						const payload = await readOpenedShare({
							sessionToken: opened.sessionToken,
							...(preview ? { preview: true } : {}),
							// A file whose version has not changed is not sent again.
							...(shown?.type === "output"
								? {
										knownRevisionId:
											shown.revision.contentKey ?? shown.revision.id,
									}
								: {}),
						});
						if (payload === "archived") return payload;
						return keepShownContent(payload, shown);
					},
					(payload) => {
						if (payload === "archived") {
							showArchived();
							return;
						}
						showReady({
							payload: {
								...payload,
								access: opened.payload.access,
								...(preview ? { canManage: false } : {}),
							},
							sessionToken: opened.sessionToken,
						});
					},
					fail,
				);
			})
			.catch(fail);
		return () => {
			alive = false;
			stopRefreshing?.();
		};
	}, [id, verification, preview]);

	const organization =
		state.status === "email" ||
		state.status === "password" ||
		state.status === "connection-lost"
			? state.organization
			: state.status === "ready" || state.status === "guest"
				? lastReady.current?.payload.organization
				: null;
	const { locale, t } = guestCopy(organization);
	// A guest app sets the document's language itself.
	const ownsLanguage = !preview && state.status !== "guest";
	useEffect(() => {
		if (ownsLanguage) document.documentElement.lang = locale;
	}, [ownsLanguage, locale]);

	const openAgain = () => {
		opening.current = null;
		setState({ status: "loading" });
		setVerification((value) => value + 1);
	};

	if (state.status === "email")
		return (
			<ShareEmailForm
				id={id}
				mayAsk={state.mayAsk}
				sampleEmail={state.sampleEmail}
				preview={preview}
				organization={state.organization}
				onVerified={(token) => {
					if (preview) previewSession.current = { id, token };
					else storeShareLinkSession(id, token);
					openAgain();
				}}
			/>
		);

	if (state.status === "password")
		return (
			<SharePasswordForm
				id={id}
				preview={preview}
				organization={state.organization}
				onOpened={(token) => {
					if (preview) previewSession.current = { id, token };
					else storeShareLinkSession(id, token);
					openAgain();
				}}
			/>
		);

	if (preview && state.status === "loading")
		return <LoadingArea label="Loading preview" />;
	if (
		state.status === "not-invited" ||
		(preview && state.status === "unavailable")
	)
		return (
			<SharePreviewUnavailable notInvited={state.status === "not-invited"} />
		);
	if (state.status === "loading") return <ShareOpeningScreen />;
	if (state.status === "archived") return <ShareArchivedFileScreen />;
	if (state.status === "connection-lost")
		return (
			<ShareConnectionLostScreen
				organization={state.organization}
				onRetry={openAgain}
			/>
		);
	if (state.status === "unavailable")
		return (
			<ShareUnavailableScreen
				signedIn={state.signedIn}
				onRetry={isShareLinkId(id) ? openAgain : undefined}
			/>
		);
	if (state.status === "guest") {
		const appView = (
			<GuestAppScreen
				state={state.guest}
				embedded={preview || Boolean(state.from)}
				appInput={
					!preview && !state.from && appInput.current?.id === id
						? appInput.current.value
						: undefined
				}
				setState={(guest) =>
					setState({ status: "guest", guest, from: state.from })
				}
				forget={() => storeShareLinkSession(id, null)}
			/>
		);
		const ready = lastReady.current;
		if (state.from && ready)
			return (
				<Suspense
					fallback={<LoadingArea label={t("share_opening_workspace")} />}
				>
					<SharedResourceView
						payload={ready.payload}
						sessionToken={ready.sessionToken}
						onOpenApp={(appId) => void openWorkspaceApp(appId)}
						appView={appView}
						embedded={preview}
					/>
				</Suspense>
			);
		return appView;
	}

	return (
		<Suspense
			fallback={<LoadingArea label={t("share_opening_link_content")} />}
		>
			<SharedResourceView
				payload={state.payload}
				sessionToken={state.sessionToken}
				onOpenApp={(appId) => void openWorkspaceApp(appId)}
				back={back}
				embedded={preview}
			/>
		</Suspense>
	);
}
