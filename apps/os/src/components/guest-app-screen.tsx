import { ArrowLeft, ShieldCheck } from "@phosphor-icons/react";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { AppRuntimeGuestNameSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { Translate } from "@tedix/widget-i18n";
import {
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useMemo,
	useState,
} from "react";
import { AppRuntimeFrame } from "@/components/app-runtime-frame";
import { GuestThemeButton } from "@/components/app-theme-button";
import { AppTranslateButton } from "@/components/app-translate-button";
import { guestCopy, sharedOn } from "@/components/guest-app-copy";
import {
	type GuestPageState,
	guestRequest,
	guestSave,
	identifyGuest,
	requestGuestApp,
} from "@/components/guest-app-state";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import { handleAppRuntimeCall } from "@/lib/app-runtime-host";
import type {
	AppRuntimeContext,
	AppRuntimeDraft,
} from "@/lib/app-runtime-host-types";
import { buildAppRuntimeDocument } from "@/lib/app-runtime-document";
import { createAppRuntimeServerCall } from "@/lib/app-runtime-session";
import { useAppRuntimeTranslation } from "@/lib/app-runtime-translation";
import { OrganizationMark } from "@/shared/organization-mark";

const ShareControls = lazy(() =>
	import("@/components/share-controls").then((module) => ({
		default: module.ShareControls,
	})),
);

/** A guest's app once its share session is known, in the organization's words. */
export function GuestAppScreen({
	embedded = false,
	state,
	setState,
	forget,
	back,
}: {
	embedded?: boolean;
	state: GuestPageState;
	setState: (state: GuestPageState) => void;
	/** Drops the stored share session after the server refuses it. */
	forget: () => void;
	/** Returns to the shared workspace the app was opened from. */
	back?: { label: string; onBack: () => void };
}) {
	const organization =
		state.status === "ready" || state.status === "identify"
			? state.share.organization
			: null;
	const { locale, t } = useMemo(() => guestCopy(organization), [organization]);
	useEffect(() => {
		document.documentElement.lang = locale;
	}, [locale]);

	if (state.status === "loading")
		return (
			<main
				className="mx-auto grid min-h-dvh w-full max-w-5xl place-items-center p-4"
				aria-busy
			>
				<Text as="p" role="body" tone="secondary" className="m-0">
					{t("share_opening_app")}
				</Text>
			</main>
		);
	if (state.status === "unavailable")
		return (
			<main className="mx-auto grid min-h-dvh w-full max-w-xl place-items-center p-4">
				<Alert variant="destructive">
					<AlertTitle>{t("share_link_unavailable")}</AlertTitle>
					<AlertDescription>
						{t("share_link_unavailable_hint")}
					</AlertDescription>
				</Alert>
			</main>
		);
	if (state.status === "identify")
		return (
			<GuestName
				t={t}
				embedded={embedded}
				appName={state.app.app.name}
				back={
					back ??
					(embedded
						? undefined
						: {
								label:
									state.app.app.workspaceName ??
									state.share.organization?.name ??
									state.app.app.name,
								onBack: () => window.history.back(),
							})
				}
				onContinue={async (guestName) => {
					try {
						setState(await identifyGuest(state, guestName));
					} catch {
						forget();
						setState({ status: "unavailable" });
					}
				}}
			/>
		);
	return (
		<GuestApp
			state={state}
			t={t}
			locale={locale}
			back={back}
			embedded={embedded}
		/>
	);
}

function GuestName({
	embedded,
	appName,
	back,
	t,
	onContinue,
}: {
	embedded?: boolean;
	appName: string;
	back?: { label: string; onBack: () => void };
	t: Translate;
	onContinue: (name: string) => Promise<void>;
}) {
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const parsed = AppRuntimeGuestNameSchema.safeParse(name);
	return (
		<div
			className={`mx-auto grid w-full max-w-md place-items-center p-4 ${embedded ? "min-h-80" : "min-h-dvh"}`}
		>
			<form
				className="flex w-full flex-col gap-4"
				onSubmit={(event) => {
					event.preventDefault();
					if (!parsed.success || busy) return;
					setBusy(true);
					void onContinue(parsed.data);
				}}
			>
				{back ? (
					<Button type="button" variant="ghost" onClick={back.onBack}>
						<ArrowLeft size={16} aria-hidden />
						{t("share_back", { name: back.label })}
					</Button>
				) : null}
				<Text as="p" role="body" className="m-0">
					{appName}
					{back ? ` · ${back.label}` : ""}
				</Text>
				<Text as="h1" role="section">
					{t("share_guest_name")}
				</Text>
				<Text as="p" className="m-0" tone="secondary" id="guest-name-hint">
					{t("share_guest_name_hint")}
				</Text>
				<Input
					className="min-h-11"
					aria-label={t("share_guest_name")}
					aria-describedby="guest-name-hint"
					autoComplete="name"
					maxLength={80}
					required
					value={name}
					onChange={(event) => setName(event.target.value)}
					disabled={busy}
				/>
				<Button
					className="min-h-11"
					style={{ color: "var(--primary-foreground)" }}
					type="submit"
					disabled={!parsed.success || busy}
				>
					{t("share_guest_continue")}
				</Button>
			</form>
		</div>
	);
}

function GuestApp({
	embedded,
	state,
	t,
	locale,
	back,
}: {
	embedded?: boolean;
	state: Extract<GuestPageState, { status: "ready" }>;
	t: Translate;
	locale: string;
	back?: { label: string; onBack: () => void };
}) {
	// A workspace link names the app on every call; an app link names its own.
	const { app, sessionToken, share, guestName, appId } = state;
	const translation = useAppRuntimeTranslation(app.app.settings);
	const context = useMemo<AppRuntimeContext>(
		() => ({
			workspaceId: app.app.workspaceId,
			gadget: {
				id: app.app.id,
				name: app.app.name,
				revision: app.app.revision,
			},
			role: app.role,
			settings: app.app.settings,
			grants: app.app.grants,
		}),
		[app],
	);
	const callServer = useMemo(
		() =>
			createAppRuntimeServerCall(
				{
					open: () => requestGuestApp(sessionToken, guestName, appId),
					call: async (input) => {
						return guestRequest<{ result: JsonValue }>(
							"/api/os-shared/app/call",
							{
								sessionToken,
								...(appId ? { appId } : {}),
								session: input.session,
								method: input.method,
								args: input.args,
							},
						);
					},
				},
				{
					workspaceId: app.app.workspaceId,
					gadgetId: app.app.id,
					revisionId: app.revisionId,
				},
				app,
			),
		[app, sessionToken, guestName, appId],
	);
	// Unsaved changes of this visit; they live only in this page.
	const drafts = useMemo(() => new Map<string, AppRuntimeDraft>(), []);
	const target = useMemo(
		() => ({ sessionToken, ...(appId ? { appId } : {}) }),
		[sessionToken, appId],
	);
	const onCall = useCallback(
		(method: unknown, args: unknown) =>
			handleAppRuntimeCall(
				{
					context,
					resources: [],
					readOutput: async () => {
						throw new Error("Guests read through the share session");
					},
					// The page cannot see which file a slot is; each call names the
					// slot and the server checks the link, the visitor and the file.
					serverResolvesSlots: true,
					drafts,
					readOutputRevision: (_outputId, revision, slot) =>
						guestRequest("/api/os-shared/app/revision", {
							...target,
							slot,
							...(revision === undefined ? {} : { revision }),
						}),
					readOutputChanges: ({ slot, sinceRevision }) =>
						guestRequest("/api/os-shared/app/changes", {
							...target,
							slot,
							sinceRevision,
						}),
					readOutputImage: async ({ slot, url }) =>
						(
							await guestRequest<{ dataUrl: string }>(
								"/api/os-shared/app/image",
								{ ...target, slot, url },
							)
						).dataUrl,
					...(app.role === "edit"
						? {
								patchOutput: ({ slot, baseRevision, patch, explicit }) =>
									guestSave({
										...target,
										slot,
										baseRevision,
										patch,
										explicit,
									}),
							}
						: {}),
					readSlot: async (slot) =>
						(
							await guestRequest<{ revision: { content: OsOutputContent } }>(
								"/api/os-shared/app/read",
								{ sessionToken, ...(appId ? { appId } : {}), slot },
							)
						).revision.content,
					callServer,
				},
				method,
				args,
			),
		[context, callServer, sessionToken, appId, target, app.role, drafts],
	);
	const html = useMemo(
		() => buildAppRuntimeDocument(app.app.files),
		[app.app.files],
	);
	return (
		// Like a shared artifact: one thin bar is the only chrome, and the app
		// fills the rest of the viewport edge to edge on its own background.
		<div
			className={`flex w-full flex-col ${embedded ? "min-h-[32rem] flex-1 lg:min-h-0" : "h-dvh"}`}
			data-guest-app
		>
			{!embedded && (
				<div
					className="shrink-0 border-b border-kumo-hairline bg-kumo-base"
					data-guest-bar
				>
					{/* One row, the organization's mark and name only. Viewer tools
				    such as Translate join the trailing group. */}
					<header className="flex min-h-10 min-w-0 items-center gap-2 px-3 sm:px-4">
						{back ? (
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("share_back", { name: back.label })}
								onClick={back.onBack}
								data-guest-back
							>
								<ArrowLeft size={16} aria-hidden />
							</Button>
						) : null}
						<OrganizationMark
							name={share.organization?.name ?? app.app.name}
							logoUrl={share.organization?.logoUrl ?? null}
						/>
						<Text
							as="h1"
							role="body"
							weight="semibold"
							className="m-0 min-w-0 flex-1 truncate"
						>
							{share.organization?.name && `${share.organization.name} · `}
							<Text as="span" tone="secondary">
								{app.app.name}
							</Text>
						</Text>
						<Text
							as="p"
							role="label"
							tone="secondary"
							className="m-0 shrink-0 max-sm:hidden"
							data-shared-by
						>
							{t("share_shared_by", {
								name: share.share.sharedByName ?? t("share_someone"),
							})}
							{share.share.createdAt
								? ` · ${sharedOn(share.share.createdAt, locale)}`
								: ""}
						</Text>
						<div
							className="flex shrink-0 items-center gap-1"
							hidden={embedded}
							data-guest-bar-tools
						>
							{share.canManage && !appId ? (
								<Suspense fallback={null}>
									<ShareControls
										resourceType="gadget"
										resourceId={app.app.id}
										currentRevisionId={app.revisionId}
									/>
								</Suspense>
							) : null}
							<Badge variant="success" title={t("share_no_sign_in")}>
								<ShieldCheck size={13} aria-hidden />{" "}
								{t(app.role === "edit" ? "share_can_edit" : "share_can_use")}
							</Badge>
							<AppTranslateButton translation={translation} compact />
							<GuestThemeButton
								compact
								labels={{
									light: t("share_light_mode"),
									dark: t("share_dark_mode"),
									switchToLight: t("share_switch_to_light"),
									switchToDark: t("share_switch_to_dark"),
								}}
							/>
						</div>
					</header>
					{(share.share.note || share.share.policyReason) && (
						<div className="grid gap-2 px-3 pb-2 sm:px-4">
							{share.share.note && (
								<Text as="p" role="body" tone="secondary" className="m-0">
									{share.share.note}
								</Text>
							)}
							{share.share.policyReason && (
								<Alert variant="warning">
									<AlertTitle>{t("share_access_narrowed")}</AlertTitle>
									<AlertDescription>
										{share.share.policyReason}
									</AlertDescription>
								</Alert>
							)}
						</div>
					)}
				</div>
			)}
			<AppRuntimeFrame
				key={app.revisionId}
				html={html}
				title={app.app.name}
				onCall={onCall}
				layout="fill"
				translation={translation.channel}
			/>
		</div>
	);
}
