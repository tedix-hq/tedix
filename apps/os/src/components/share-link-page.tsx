import type { OsShareAccess } from "@tedix/api-contract/schemas/os-share-links";
import { isAppRuntimeManifest } from "@tedix/api-contract/utils/app-runtime";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { guestCopy } from "@/components/guest-app-copy";
import { GuestAppScreen } from "@/components/guest-app-screen";
import {
	type GuestPageState,
	type GuestShare,
	openGuestApp,
} from "@/components/guest-app-state";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { followDeviceTheme } from "@/lib/theme";
import type { SharePayload } from "@/components/shared-resource-page";
import {
	isShareLinkId,
	readShareLinkSession,
	shareLinkPath,
	storeShareLinkSession,
} from "@/lib/share-link-session";
import { pollShareSession, shareRequest } from "@/lib/share-session-refresh";

// App links do not need the file viewers or workspace sharing controls.
const SharedResourceView = lazy(() =>
	import("@/components/shared-resource-page").then((module) => ({
		default: module.SharedResourceView,
	})),
);

type OpenedShare = SharePayload &
	GuestShare & {
		access?: OsShareAccess;
		/** The link is for signed-in people and this visitor is not signed in. */
		needsSignIn?: boolean;
		needsEmailCode?: boolean;
	};

type Opened = { payload: OpenedShare; sessionToken: string };
type OpenedPage = Opened & { guest?: GuestPageState; from?: string };

type PageState =
	| { status: "loading" }
	| { status: "email" }
	| { status: "not-invited" }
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
 * A refresh that says the file is `unchanged` carries no body: the page keeps
 * the one it already shows. Anything else is taken as sent.
 */
function keepShownContent(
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
function opensAsGuestApp(payload: SharePayload): boolean {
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

function subtitle(access: OsShareAccess | undefined): string {
	if (access === "anyone_with_link")
		return "Shared with you · no sign-in needed";
	if (access === "invited") return "Shared with you · invited by email";
	if (access) return "Shared with you · opened with your Tedix sign-in";
	return "Shared with you";
}

/**
 * Resume this tab's session for the link, or open the link afresh. A stored
 * session the server refuses is dropped and the link is opened again, so a
 * bookmark keeps working after the session ends.
 */
async function openShareLink(
	id: string,
): Promise<Opened | "sign-in" | "email"> {
	const stored = readShareLinkSession(id);
	if (stored) {
		try {
			const payload = await shareRequest<OpenedShare>(
				"/api/os-shared/session",
				{
					sessionToken: stored,
				},
			);
			return { payload, sessionToken: stored };
		} catch {
			storeShareLinkSession(id, null);
		}
	}
	const payload = await shareRequest<OpenedShare>("/api/os-shared/open", {
		id,
	});
	if (payload.needsEmailCode) return "email";
	if (payload.needsSignIn) return "sign-in";
	if (!payload.sessionToken) throw new Error("Share unavailable");
	storeShareLinkSession(id, payload.sessionToken);
	return { payload, sessionToken: payload.sessionToken };
}

async function openSharePage(
	id: string,
	preview: boolean,
): Promise<OpenedPage | "sign-in" | "email"> {
	const opened = await openShareLink(id);
	if (typeof opened === "string") return opened;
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

/**
 * `/s/<id>` on the organization's own host: one permanent address for a
 * shared app, workspace or file. Links for anyone open without an account;
 * invited links ask for an email code; organization links ask for sign-in.
 */
export function ShareLinkPage({
	id,
	preview = false,
}: {
	id: string;
	/**
	 * Shown inside the workspace to the person sharing. The link is opened the
	 * way a recipient opens it, so every read uses the link's access, and the
	 * address bar, the theme and the Share button are left alone.
	 */
	preview?: boolean;
}) {
	const [state, setState] = useState<PageState>({ status: "loading" });
	const [verification, setVerification] = useState(0);
	// Share redemption and app opening must run together through effect replay.
	const opening = useRef<{
		id: string;
		promise: Promise<OpenedPage | "sign-in" | "email">;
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
		if (!preview && (backFromSignIn || url.hash))
			window.history.replaceState(window.history.state, "", url.pathname);
		let alive = true;
		let stopRefreshing: (() => void) | undefined;
		const fail = () => {
			if (!alive) return;
			storeShareLinkSession(id, null);
			lastReady.current = null;
			setState({ status: "unavailable", signedIn: backFromSignIn });
		};
		if (opening.current?.id !== id)
			opening.current = { id, promise: openSharePage(id, preview) };
		opening.current.promise
			.then((result) => {
				if (!alive) return;
				if (result === "email") {
					opening.current = null;
					setState({ status: preview ? "not-invited" : "email" });
					return;
				}
				if (result === "sign-in") {
					opening.current = null;
					// Signed in and still refused: this account is not on the link.
					if (backFromSignIn || preview) fail();
					else window.location.assign(`${shareLinkPath(id)}?${SIGN_IN_PARAM}`);
					return;
				}
				const { guest, from, ...opened } = result;
				if (guest) setState({ status: "guest", guest, from });
				else setState({ status: "ready", ...opened });
				if (guest && from === undefined) return;
				lastReady.current = opened;
				// The readable suffix makes the permanent address tell people what
				// it opens; only the id resolves it.
				const slug = opened.payload.share?.slug;
				if (!preview && slug) {
					const path = shareLinkPath(id, slug);
					if (window.location.href !== new URL(path, url.origin).href)
						window.history.replaceState(window.history.state, "", path);
				}
				// Every read is rechecked, so turning the link off or narrowing
				// it reaches an open page within seconds.
				stopRefreshing = pollShareSession(
					async () => {
						const shown = lastReady.current?.payload.resource;
						const payload = await shareRequest<OpenedShare>(
							"/api/os-shared/session",
							{
								sessionToken: opened.sessionToken,
								// A file whose version has not changed is not sent again.
								...(shown?.type === "output"
									? { knownRevisionId: shown.revision.id }
									: {}),
							},
						);
						return keepShownContent(payload, shown);
					},
					(payload) =>
						showReady({
							payload: {
								...payload,
								access: opened.payload.access,
								...(preview ? { canManage: false } : {}),
							},
							sessionToken: opened.sessionToken,
						}),
					fail,
				);
			})
			.catch(fail);
		return () => {
			alive = false;
			stopRefreshing?.();
		};
	}, [id, verification, preview]);

	if (state.status === "email")
		return (
			<ShareEmailForm
				id={id}
				onVerified={() => {
					opening.current = null;
					setState({ status: "loading" });
					setVerification((value) => value + 1);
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
			<Alert variant="warning" data-share-preview-unavailable>
				<AlertTitle>
					{state.status === "not-invited"
						? "Only invited people can open this link"
						: "This link can't be opened right now"}
				</AlertTitle>
				<AlertDescription>
					{state.status === "not-invited"
						? "Add your own email to the invite list to see what they see."
						: "People who open it are told it is unavailable."}
				</AlertDescription>
			</Alert>
		);
	// Before the link opens, the organization is unknown: the guest's own
	// browser language picks the words.
	if (state.status === "loading" || state.status === "unavailable") {
		const { t } = guestCopy();
		if (state.status === "loading")
			return (
				<main
					className="mx-auto grid min-h-dvh w-full max-w-5xl place-items-center p-4"
					aria-busy
				>
					<Text as="p" role="body" tone="secondary" className="m-0">
						{t("share_opening_link")}
					</Text>
				</main>
			);
		return (
			<main className="mx-auto grid min-h-dvh w-full max-w-xl place-items-center p-4">
				<Alert variant="destructive" data-share-unavailable>
					<AlertTitle>{t("share_link_unavailable")}</AlertTitle>
					<AlertDescription>
						{state.signedIn
							? t("share_no_access_hint")
							: t("share_link_unavailable_hint")}
					</AlertDescription>
				</Alert>
			</main>
		);
	}
	if (state.status === "guest") {
		const appView = (
			<GuestAppScreen
				state={state.guest}
				embedded={preview || Boolean(state.from)}
				setState={(guest) =>
					setState({ status: "guest", guest, from: state.from })
				}
				forget={() => storeShareLinkSession(id, null)}
				back={
					state.from
						? {
								label: state.from,
								onBack: () => {
									const ready = lastReady.current;
									if (ready) setState({ status: "ready", ...ready });
								},
							}
						: undefined
				}
			/>
		);
		const ready = lastReady.current;
		if (state.from && ready)
			return (
				<Suspense fallback={<LoadingArea label="Opening shared workspace" />}>
					<SharedResourceView
						payload={ready.payload}
						sessionToken={ready.sessionToken}
						subtitle={subtitle(
							ready.payload.access ?? ready.payload.share.access,
						)}
						onOpenApp={(appId) => void openWorkspaceApp(appId)}
						appView={appView}
						embedded={preview}
					/>
				</Suspense>
			);
		return appView;
	}

	return (
		<Suspense fallback={<LoadingArea label="Opening shared content" />}>
			<SharedResourceView
				payload={state.payload}
				sessionToken={state.sessionToken}
				subtitle={subtitle(state.payload.access ?? state.payload.share.access)}
				onOpenApp={(appId) => void openWorkspaceApp(appId)}
				embedded={preview}
			/>
		</Suspense>
	);
}

function ShareEmailForm({
	id,
	onVerified,
}: {
	id: string;
	onVerified: () => void;
}) {
	const [email, setEmail] = useState("");
	const [code, setCode] = useState("");
	const [sent, setSent] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const sendCode = async () => {
		setBusy(true);
		setError("");
		try {
			await shareRequest("/api/os-shared/email/request", { id, email });
			setSent(true);
		} catch {
			setError("Couldn't request a code. Please try again.");
		} finally {
			setBusy(false);
		}
	};
	return (
		<main className="mx-auto grid min-h-dvh w-full max-w-sm content-center gap-4 p-4">
			<Text as="h1" role="title">
				Enter your email
			</Text>
			<Text as="p" tone="secondary">
				Open this invitation with an email code. You need no Tedix account.
			</Text>
			<form
				className="grid gap-3"
				onSubmit={async (event) => {
					event.preventDefault();
					if (!sent) {
						await sendCode();
						return;
					}
					setBusy(true);
					setError("");
					try {
						const result = await shareRequest<OpenedShare>(
							"/api/os-shared/email/verify",
							{
								id,
								email,
								code,
							},
						);
						if (!result.sessionToken) {
							setError(
								"Code invalid or expired. Check the code or request a new one.",
							);
							return;
						}
						storeShareLinkSession(id, result.sessionToken);
						onVerified();
					} catch {
						setError(
							"Code invalid or expired. Check the code or request a new one.",
						);
					} finally {
						setBusy(false);
					}
				}}
			>
				<Input
					aria-label="Email"
					type="email"
					autoComplete="email"
					required
					maxLength={254}
					value={email}
					disabled={busy}
					onChange={(event) => {
						setEmail(event.target.value);
						setSent(false);
						setCode("");
					}}
				/>
				{sent ? (
					<>
						<Text as="p" role="body" aria-live="polite">
							If this email is invited, we sent a code
						</Text>
						<Input
							aria-label="6-digit code"
							inputMode="numeric"
							autoComplete="one-time-code"
							pattern="[0-9]{6}"
							maxLength={6}
							required
							value={code}
							onChange={(event) => setCode(event.target.value)}
						/>
					</>
				) : null}
				{error ? (
					<Text as="p" tone="error" aria-live="polite">
						{error}
					</Text>
				) : null}
				<Button type="submit" disabled={busy}>
					{sent ? "Open shared link" : "Send code"}
				</Button>
				{sent ? (
					<Button
						type="button"
						variant="ghost"
						disabled={busy}
						onClick={() => void sendCode()}
					>
						Send another code
					</Button>
				) : null}
			</form>
		</main>
	);
}
