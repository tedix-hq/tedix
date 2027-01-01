import {
	guestCopy,
	ShareCopyContext,
	sharedOn,
} from "@/components/guest-app-copy";
import type { GuestShare } from "@/components/guest-app-state";
import { ContinueInChat } from "@/components/continue-in-chat";
import { subtitle } from "@/components/share-link-open";
import { sharePayloadRequest } from "@/components/share-payload-checks";
import { OrganizationMark } from "@/shared/organization-mark";
import { ArrowLeft, ArrowRight } from "@phosphor-icons/react";
import type {
	OsShareAccess,
	OsShareFileRole,
	OsShareLink,
	OsShareRole,
} from "@tedix/api-contract/schemas/os-share-links";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import {
	CATALOG_SURFACE_ENTRY,
	CatalogSurfaceConfigSchema,
} from "@tedix/api-contract/schemas/os-catalog-surface";
import {
	lazy,
	Suspense,
	type ReactNode,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { SharedGadgetCard, type SharedGadget } from "./shared-gadget-card";
import { SharedReviewBatch } from "./shared-review-batch";
import { GuestReview } from "./guest-review";
import {
	SharedWorkspaceContents,
	type SharedWorkspaceFile,
} from "@/components/shared-workspace-contents";
import { ShareControls } from "@/components/share-controls";
import { GuestThemeButton } from "@/components/app-theme-button";
import { OutputContentView } from "@/components/output-content";
import { SharedFileView } from "@/components/shared-file-view";
import { followDeviceTheme } from "@/lib/theme";
import { adoptShareLinkAddress } from "@/lib/share-link-session";
import { pollShareSession } from "@/lib/share-session-refresh";

const CatalogSurfaceApp = lazy(() =>
	import("./catalog-surface-app").then((module) => ({
		default: module.CatalogSurfaceApp,
	})),
);

const SharedFileEditor = lazy(() =>
	import("./shared-file-editor").then((module) => ({
		default: module.SharedFileEditor,
	})),
);
const AskForAccess = lazy(() =>
	import("./ask-for-access").then((module) => ({
		default: module.AskForAccess,
	})),
);

export type SharePayload = {
	ownFile?: "active";
	/** Fictional identity used by the sample server, including owner previews. */
	sampleGuestEmail?: string | null;
	/** What a signed-in colleague may do with the one file they were given. */
	fileRole?: OsShareFileRole;
	mayAskForMore?: boolean;
	/** Carries the organization's visitor language and wording. */
	organization?: GuestShare["organization"];
	access?: OsShareAccess;
	share: {
		id: string;
		/** The link's permanent id; an old `#token=` link moves to `/s/<id>`. */
		publicId?: string;
		access?: OsShareAccess;
		resourceType: OsShareLink["resourceType"];
		role: OsShareRole;
		effectiveRole: OsShareRole;
		revisionMode: "living" | "pinned";
		note: string | null;
		expiresAt: string | null;
		createdAt?: string;
		/** Who made the link, for the "Shared by <name> · <date>" line. */
		sharedByName?: string | null;
		/** The readable suffix of the link's address. */
		slug?: string;
		policyReason: string | null;
	};
	/** True when the visitor may manage this link, so the page offers Share. */
	canManage?: boolean;
	resource:
		| { type: "review"; title: string; batchId: string }
		| {
				type: "gadget";
				gadget: Omit<SharedGadget, "revision"> & { workspaceId: string };
				revision: NonNullable<SharedGadget["revision"]>;
				sheetRevisions?: Record<string, string>;
				openPath: string | null;
		  }
		| {
				type: "workspace";
				workspace: { id: string; name: string; description: string | null };
				gadgets: Array<SharedGadget & { opensWithoutSignIn?: boolean }>;
				/** Documents, sheets and slides without data from connected accounts. */
				files?: SharedWorkspaceFile[];
				/** How many files were left out because they hold connected data. */
				hiddenFileCount?: number;
				openPath: string | null;
		  }
		| {
				type: "output";
				output: { id: string; title: string };
				revision: {
					id: string;
					revision: number;
					content: OsOutputContent;
					contentKey?: string;
				};
		  };
	sessionToken?: string;
};

type PageState =
	| { status: "loading" }
	| { status: "ready"; payload: SharePayload; sessionToken: string }
	| { status: "unavailable" };

export function SharedResourcePage() {
	const [state, setState] = useState<PageState>({ status: "loading" });
	// Reuse an in-flight redemption across StrictMode effect replay. No original
	// link secret is retained here; only the request promise.
	const pendingOpening = useRef<Promise<SharePayload> | null>(null);

	useEffect(() => followDeviceTheme(), []);

	useEffect(() => {
		let stopCurrent = () => {};
		const open = () => {
			stopCurrent();
			setState({ status: "loading" });
			const token = new URLSearchParams(window.location.hash.slice(1)).get(
				"token",
			);
			window.history.replaceState(
				window.history.state,
				"",
				window.location.pathname + window.location.search,
			);
			// A new link replaces any pending redemption; it never falls back on failure.
			const pending = token ? null : pendingOpening.current;
			if (!token && !pending) {
				setState({ status: "unavailable" });
				return;
			}
			let alive = true;
			let stopRefreshing: (() => void) | undefined;
			stopCurrent = () => {
				alive = false;
				stopRefreshing?.();
			};
			const fail = () => {
				if (!alive) return;
				pendingOpening.current = null;
				setState({ status: "unavailable" });
				stopCurrent();
			};
			const opening =
				pending ?? sharePayloadRequest("/api/os-shared/redeem", { token });
			pendingOpening.current = opening;
			opening
				.then((payload) => {
					if (!alive) return;
					const sessionToken = payload.sessionToken;
					pendingOpening.current = null;
					if (!sessionToken) {
						fail();
						return;
					}
					// Storage is never authority: redemption must succeed on the server.
					// An old link moves to the link's permanent address and its own
					// session key; the router then shows that page, which resumes
					// this session.
					if (payload.share.publicId) {
						adoptShareLinkAddress(
							payload.share.publicId,
							sessionToken,
							payload.share.slug,
						);
						return;
					}
					setState({ status: "ready", payload, sessionToken });
					stopRefreshing = pollShareSession(
						() =>
							sharePayloadRequest("/api/os-shared/session", {
								sessionToken,
							}),
						(next) =>
							setState({ status: "ready", payload: next, sessionToken }),
						fail,
					);
				})
				.catch(fail);
		};
		const onHashChange = () => {
			// Removing a redeemed fragment is not a request to reopen the previous share.
			if (new URLSearchParams(window.location.hash.slice(1)).has("token"))
				open();
		};
		window.addEventListener("hashchange", onHashChange);
		open();
		return () => {
			stopCurrent();
			window.removeEventListener("hashchange", onHashChange);
		};
	}, []);

	if (state.status === "loading") {
		return (
			<main className="mx-auto grid min-h-screen w-full max-w-5xl place-items-center p-6">
				<LoadingArea label={guestCopy().t("share_opening_share")} />
			</main>
		);
	}
	if (state.status === "unavailable") {
		const { t } = guestCopy();
		return (
			<main className="mx-auto grid min-h-screen w-full max-w-xl place-items-center p-6">
				<Alert variant="destructive">
					<AlertTitle>{t("share_link_unavailable")}</AlertTitle>
					<AlertDescription>
						{t("share_resource_unavailable_hint")}
					</AlertDescription>
				</Alert>
			</main>
		);
	}
	return (
		<SharedResourceView
			payload={state.payload}
			sessionToken={state.sessionToken}
		/>
	);
}

/** What an open share shows: an app, a workspace's contents, or a file. */
type SharedResourceViewProps = {
	payload: SharePayload;
	sessionToken: string;
	appView?: ReactNode;
	/** Set when the person came here from another Tedix page. */
	back?: () => void;
	/** Inside a dialog: the surrounding surface sets the size and scrolls. */
	embedded?: boolean;
	/** Opens one of a shared workspace's apps in the guest sandbox. */
	onOpenApp?: (appId: string) => void;
};

export function SharedResourceView(props: SharedResourceViewProps) {
	const { payload, sessionToken, embedded } = props;
	if (payload.resource.type === "review")
		return (
			<GuestReview
				key={`${sessionToken}:${payload.resource.batchId}`}
				batchId={payload.resource.batchId}
				sessionToken={sessionToken}
				sharedBy={payload.share.sharedByName}
				organization={payload.organization?.name}
				embedded={embedded}
			/>
		);
	return (
		<StandardSharedResourceView
			{...props}
			payload={{ ...payload, resource: payload.resource }}
		/>
	);
}

function StandardSharedResourceView({
	payload,
	sessionToken,
	onOpenApp,
	appView,
	back,
	embedded = false,
}: Omit<SharedResourceViewProps, "payload"> & {
	payload: SharePayload & {
		resource: Exclude<SharePayload["resource"], { type: "review" }>;
	};
}) {
	const copy = useMemo(
		() => guestCopy(payload.organization),
		[payload.organization],
	);
	const { locale, t } = copy;
	const resource = payload.resource;
	const role = payload.share.effectiveRole;
	const sharedDeckOrSheet =
		resource.type === "output" &&
		(resource.revision.content.kind === "presentation" ||
			resource.revision.content.kind === "sheet");
	const dashboard =
		resource.type === "gadget" &&
		resource.revision.manifest.entry === CATALOG_SURFACE_ENTRY
			? resource
			: null;
	const canUseDashboard =
		payload.share.access === "organization" && role === "use";
	const dashboardConfig =
		dashboard && canUseDashboard
			? CatalogSurfaceConfigSchema.safeParse(dashboard.revision.manifest.config)
			: null;
	const pinnedDashboard = payload.share.revisionMode === "pinned";
	const missingDashboardSnapshot =
		pinnedDashboard &&
		!dashboard?.sheetRevisions &&
		dashboardConfig?.success &&
		Object.keys(dashboardConfig.data.dataSources ?? {}).length > 0;
	const title =
		resource.type === "output"
			? resource.output.title
			: resource.type === "gadget"
				? resource.gadget.name
				: resource.workspace.name;
	const gadgets: SharedGadget[] =
		resource.type === "gadget"
			? [{ ...resource.gadget, revision: resource.revision }]
			: resource.type === "workspace"
				? resource.gadgets
				: [];
	const gadgetCards = (
		<section className="grid gap-4">
			{gadgets.map((gadget) => (
				<SharedGadgetCard key={gadget.id} gadget={gadget} role={role} />
			))}
		</section>
	);
	const attribution =
		!payload.share.sharedByName && payload.share.access === "anyone_with_link"
			? t("share_shared_from", {
					name: payload.organization?.name ?? "Tedix",
				})
			: t("share_shared_by", {
					name: payload.share.sharedByName ?? t("share_someone"),
				});
	const shareResource =
		resource.type === "output"
			? {
					outputId: resource.output.id,
					outputKind: resource.revision.content.kind,
					currentRevisionId: resource.revision.id,
				}
			: resource.type === "gadget"
				? {
						resourceType: "gadget" as const,
						resourceId: resource.gadget.id,
						currentRevisionId: resource.revision.id,
					}
				: {
						resourceType: "workspace" as const,
						resourceId: resource.workspace.id,
					};
	const readView = resource.type === "output" && (
		<div
			className="shared-reader-output flex-1 lg:min-h-0 lg:overflow-y-auto"
			data-shared-output
		>
			<OutputContentView
				content={resource.revision.content}
				hideSpeakerNotes={payload.share.access === "anyone_with_link"}
				renderFile={() => (
					<SharedFileView
						sessionToken={sessionToken}
						outputId={resource.output.id}
					/>
				)}
			/>
		</div>
	);
	return (
		<ShareCopyContext value={{ ...copy, shared: true }}>
			{/* Desktop is a full-height app whose panes scroll on their own; on small
		screens the page scrolls normally. The content is full width below the
		header, like a shared artifact. */}
			<main
				lang={locale}
				className={
					embedded
						? "flex w-full min-w-0 flex-col gap-3"
						: "flex min-h-dvh w-full flex-col gap-3 px-3 py-3 sm:px-6 sm:py-4 lg:h-dvh lg:overflow-hidden"
				}
			>
				<header
					className="flex shrink-0 flex-wrap items-start gap-3 border-b border-kumo-line pb-3"
					data-share-page-header={embedded ? undefined : ""}
				>
					{back && !embedded ? (
						<Button
							aria-label={t("share_back")}
							className="-my-1 -ms-2"
							onClick={back}
							size="icon-sm"
							variant="ghost"
						>
							<ArrowLeft aria-hidden size={18} />
						</Button>
					) : null}
					<OrganizationMark
						name={payload.organization?.name ?? "Tedix"}
						logoUrl={payload.organization?.logoUrl}
						size="sm"
					/>
					<div className="grid min-w-0 flex-1 gap-1">
						<Text
							as="h1"
							role="section"
							className="m-0 break-words"
							data-share-owner
						>
							{title}
						</Text>
						{payload.sampleGuestEmail ? (
							<Text
								as="p"
								role="label"
								tone="secondary"
								className="m-0 wrap-anywhere"
							>
								{embedded ? "Sample preview as" : "Sample guest:"}{" "}
								{payload.sampleGuestEmail}
							</Text>
						) : null}
						<Text
							as="p"
							role="label"
							tone="secondary"
							className="m-0"
							data-shared-by
						>
							{attribution}
							{payload.share.createdAt ? (
								<span className="max-sm:hidden">
									{` · ${sharedOn(payload.share.createdAt, locale)}`}
								</span>
							) : null}
						</Text>
						<Text as="p" role="label" tone="secondary" className="m-0">
							{/* A phone has room for what you can do here, not how you got in. */}
							{payload.ownFile === "active" ? (
								<span>{t("share_your_file")} · </span>
							) : (
								<span className="max-sm:hidden">
									{subtitle(payload.access ?? payload.share.access, t)} ·{" "}
								</span>
							)}
							{t(
								role === "build" || payload.fileRole === "edit"
									? "share_you_can_edit"
									: payload.fileRole === "comment"
										? "share_you_can_comment"
										: sharedDeckOrSheet
											? "share_view_only"
											: role === "edit"
												? "share_you_can_change_app"
												: role === "use"
													? "share_you_can_use"
													: "share_you_can_read",
							)}
							{payload.share.resourceType === "selection" ? (
								` · ${t("share_saved_versions")}`
							) : payload.share.revisionMode === "pinned" ? (
								` · ${t("share_saved_version")}`
							) : (
								<span className="max-sm:hidden">
									{" "}
									· {t("share_updates_appear")}
								</span>
							)}
						</Text>
					</div>
					<div
						className="flex shrink-0 items-center gap-1"
						data-share-bar-tools
					>
						{!embedded ? (
							<GuestThemeButton
								compact
								labels={{
									light: t("share_light_mode"),
									dark: t("share_dark_mode"),
									switchToLight: t("share_switch_to_light"),
									switchToDark: t("share_switch_to_dark"),
								}}
							/>
						) : null}
						{payload.fileRole &&
						!embedded &&
						payload.share.publicId &&
						resource.type === "output" &&
						resource.revision.content.kind === "document" &&
						!resource.revision.content.file ? (
							<ContinueInChat
								id={payload.share.publicId}
								title={resource.output.title}
								content={resource.revision.content}
							/>
						) : null}
						{payload.mayAskForMore && !embedded && payload.share.publicId ? (
							<Suspense fallback={null}>
								<AskForAccess
									target={{
										publicId: payload.share.publicId,
										fileRole: "edit",
									}}
									label={t("share_ask_edit")}
								/>
							</Suspense>
						) : null}
						{payload.canManage &&
						payload.share.resourceType !== "folder" &&
						payload.share.resourceType !== "selection" ? (
							<ShareControls {...shareResource} />
						) : null}
					</div>
				</header>
				{payload.share.note && (
					<Text as="p" role="body" tone="secondary" className="m-0 shrink-0">
						{payload.share.note}
					</Text>
				)}
				{payload.share.policyReason && (
					<Alert variant="warning" className="shrink-0">
						<AlertTitle>{t("share_rules_limit")}</AlertTitle>
						<AlertDescription>{payload.share.policyReason}</AlertDescription>
					</Alert>
				)}
				{role === "build" &&
					resource.type !== "output" &&
					resource.openPath && (
						<div className="shrink-0">
							<Button
								onClick={() => window.location.assign(resource.openPath!)}
							>
								{t("share_open_canvas")} <ArrowRight size={14} />
							</Button>
							<Text as="p" role="label" tone="secondary" className="mt-1">
								{t("share_canvas_hint")}
							</Text>
						</div>
					)}
				{resource.type === "workspace" &&
				resource.files &&
				(payload.share.access === "anyone_with_link" ||
					payload.share.resourceType === "folder" ||
					payload.share.resourceType === "selection") &&
				role !== "build" ? (
					<SharedWorkspaceContents
						files={resource.files}
						apps={resource.gadgets}
						hiddenFileCount={resource.hiddenFileCount ?? 0}
						noun={
							payload.share.resourceType === "workspace"
								? "workspace"
								: "folder"
						}
						sessionToken={sessionToken}
						clientReview={payload.share.resourceType === "selection"}
						onOpenApp={onOpenApp}
						appView={appView}
					/>
				) : resource.type === "output" ? (
					(payload.fileRole === "comment" || payload.fileRole === "edit") &&
					!embedded &&
					!(
						resource.revision.content.kind === "document" &&
						resource.revision.content.file
					) ? (
						<Suspense
							fallback={<LoadingArea label={t("share_opening_editor")} />}
						>
							<SharedFileEditor
								key={payload.fileRole}
								outputId={resource.output.id}
								title={resource.output.title}
								fallback={readView}
							/>
						</Suspense>
					) : (
						readView
					)
				) : dashboard ? (
					<div className="min-w-0 flex-1 lg:min-h-0 lg:overflow-y-auto">
						{missingDashboardSnapshot ? (
							<Alert variant="warning">
								<AlertTitle>This version has no saved sheet data</AlertTitle>
								<AlertDescription>
									Ask the app owner to share a new saved version.
								</AlertDescription>
							</Alert>
						) : dashboardConfig?.success ? (
							<Suspense
								fallback={<LoadingArea label={t("share_opening_dashboard")} />}
							>
								<CatalogSurfaceApp
									key={dashboard.revision.id}
									config={dashboardConfig.data}
									workspaceId={dashboard.gadget.workspaceId}
									savedSheetRevisions={
										pinnedDashboard
											? (dashboard.sheetRevisions ?? {})
											: undefined
									}
									shared
								/>
							</Suspense>
						) : (
							<Alert variant="warning">
								<AlertTitle>{t("share_dashboard_failed")}</AlertTitle>
								<AlertDescription>
									{t(
										canUseDashboard
											? "share_dashboard_settings"
											: "share_dashboard_access",
									)}
								</AlertDescription>
							</Alert>
						)}
					</div>
				) : resource.type === "gadget" && role === "use" ? (
					<div className="flex flex-1 flex-col lg:min-h-0 lg:overflow-hidden">
						<SharedReviewBatch
							shareId={payload.share.id}
							sessionToken={sessionToken}
							fallback={gadgetCards}
						/>
					</div>
				) : (
					<div className="flex-1 lg:min-h-0 lg:overflow-y-auto">
						{gadgetCards}
					</div>
				)}
			</main>
		</ShareCopyContext>
	);
}
