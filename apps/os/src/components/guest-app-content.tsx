import { sharedOutputContent } from "@/components/share-payload-checks";
import { asRecord, isRecord } from "@tedix/api-contract/utils/is-record";
import { ShieldCheck } from "@phosphor-icons/react";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { AppRuntimeGuestNameSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import type { Translate } from "@tedix/widget-i18n";
import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import { AppRuntimeFrame } from "@/components/app-runtime-frame";
import { GuestThemeButton } from "@/components/app-theme-button";
import { AppTranslateButton } from "@/components/app-translate-button";
import {
	guestAttribution,
	guestSource,
	sharedOn,
} from "@/components/guest-app-copy";
import {
	type GuestPageState,
	type GuestShare,
	guestRequest,
	guestSave,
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
import { buildAppRuntimeDocument } from "@/lib/build-app-runtime-document";
import { createAppRuntimeServerCall } from "@/lib/app-runtime-session";
import { useAppRuntimeTranslation } from "@/lib/app-runtime-translation";
import { OrganizationMark } from "@/shared/organization-mark";

const ShareControls = lazy(() =>
	import("@/components/share-controls").then((module) => ({
		default: module.ShareControls,
	})),
);

/** `result` is left out of the answer when the app returned nothing. */
function isAppCallAnswer(value: unknown): value is { result: JsonValue } {
	return isRecord(value);
}

export function GuestName({
	embedded,
	appName,
	share,
	t,
	onContinue,
}: {
	embedded?: boolean;
	appName: string;
	share: GuestShare;
	t: Translate;
	onContinue: (name: string) => Promise<void>;
}) {
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const organization = share.organization?.name;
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
					setError("");
					onContinue(parsed.data).catch(() => {
						setBusy(false);
						setError(t("share_connection_lost_hint"));
					});
				}}
			>
				<div className="flex min-w-0 items-start gap-3">
					<OrganizationMark
						name={organization ?? appName}
						logoUrl={share.organization?.logoUrl ?? null}
					/>
					<div className="grid min-w-0 gap-1">
						<Text as="h1" role="section" className="m-0 wrap-anywhere">
							{appName}
						</Text>
						<Text
							as="p"
							role="label"
							tone="secondary"
							className="m-0 wrap-anywhere"
							data-shared-by
						>
							{guestSource(share, t)}
						</Text>
					</div>
				</div>
				<div className="grid gap-1">
					<Text as="h2" role="body" weight="semibold" className="m-0">
						{t("share_guest_name")}
					</Text>
					<Text as="p" className="m-0" tone="secondary" id="guest-name-hint">
						{t("share_guest_name_hint", {
							name: organization ?? share.share.sharedByName ?? "Tedix",
						})}
					</Text>
				</div>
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
				{error ? (
					<Text as="p" tone="error" className="m-0" aria-live="polite">
						{error}
					</Text>
				) : null}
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

export function GuestApp({
	embedded,
	appInput,
	state,
	t,
	locale,
}: {
	embedded?: boolean;
	appInput?: string;
	state: Extract<GuestPageState, { status: "ready" }>;
	t: Translate;
	locale: string;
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
			...(appInput && app.app.settings.acceptsShareInput === true
				? { shareInput: appInput }
				: {}),
		}),
		[app, appInput],
	);
	const callServer = useMemo(
		() =>
			createAppRuntimeServerCall(
				{
					open: () => requestGuestApp(sessionToken, guestName, appId),
					call: async (input) => {
						const answer = await guestRequest("/api/os-shared/app/call", {
							sessionToken,
							...(appId ? { appId } : {}),
							session: input.session,
							method: input.method,
							args: input.args,
						});
						if (!isAppCallAnswer(answer)) throw new Error("Share unavailable");
						return answer;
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
					readOutputRevision: async (_outputId, revision, slot) => {
						const read = asRecord(
							await guestRequest("/api/os-shared/app/revision", {
								...target,
								slot,
								...(revision === undefined ? {} : { revision }),
							}),
						);
						if (!read?.output || !read.revision)
							throw new Error("Share unavailable");
						return { output: read.output, revision: read.revision };
					},
					readOutputChanges: ({ slot, sinceRevision }) =>
						guestRequest("/api/os-shared/app/changes", {
							...target,
							slot,
							sinceRevision,
						}),
					readOutputImage: async ({ slot, url }) => {
						const image = asRecord(
							await guestRequest("/api/os-shared/app/image", {
								...target,
								slot,
								url,
							}),
						);
						if (typeof image?.dataUrl !== "string")
							throw new Error("Share unavailable");
						return image.dataUrl;
					},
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
						sharedOutputContent(
							await guestRequest("/api/os-shared/app/read", {
								sessionToken,
								...(appId ? { appId } : {}),
								slot,
							}),
						),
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
						<OrganizationMark
							name={share.organization?.name ?? app.app.name}
							logoUrl={share.organization?.logoUrl ?? null}
						/>
						<div className="min-w-0 flex-1">
							<Text
								as="h1"
								role="body"
								weight="semibold"
								className="m-0 truncate"
							>
								{share.organization?.name ? (
									<span className="max-sm:hidden">
										{share.organization.name} ·{" "}
									</span>
								) : null}
								<span className="sm:text-kumo-subtle">{app.app.name}</span>
							</Text>
							{/* A phone has no room beside the name, so this goes below. */}
							<Text
								as="p"
								role="label"
								tone="secondary"
								className="m-0 truncate sm:hidden"
							>
								{guestSource(share, t)}
							</Text>
						</div>
						<Text
							as="p"
							role="label"
							tone="secondary"
							className="m-0 shrink-0 max-sm:hidden"
							data-shared-by
						>
							{guestAttribution(share, t)}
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
				visitorLocale={locale}
			/>
		</div>
	);
}
