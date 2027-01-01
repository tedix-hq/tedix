import { formatDateTime } from "@/lib/time";
import { showUnsavedWords } from "@/lib/unsaved-words-notice";
import { ArrowRight, ShieldCheck } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { APP_RUNTIME_ENTRY } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppRuntimeFrame } from "@/components/app-runtime-frame";
import { CanvasPresence } from "@/components/canvas-presence";
import { AppLoading } from "@/components/app-loading";
import { buildAppRuntimeDocument } from "@/lib/build-app-runtime-document";
import { handleAppRuntimeCall } from "@/lib/app-runtime-host";
import { createAppRuntimeServerCall } from "@/lib/app-runtime-session";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { AskForAccess } from "@/components/ask-for-access";
import { Badge } from "@/components/kumo/badge";
import { Button, buttonVariants } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { LoadingArea } from "@/components/loading-area";
import { Text } from "@/components/kumo/text";
import { WidgetFrame } from "@/components/widget-frame";
import { ROLE_LABEL } from "@/components/workspace-share-text";
import { osApi, osAppRuntimeCall } from "@/lib/api";
import { gadgetWidgetTargetFromManifest } from "@/lib/gadget-widget-target";
import { errorMessage, isNotFoundError } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { isWorkspaceAccessDenied } from "@/lib/workspace-verification";
import {
	useWorkspaceEventStream,
	useWorkspaceEventStreamOpen,
	workspacePollMs,
} from "@/lib/workspace-event-stream";
import { useWorkspacePresence } from "@/lib/workspace-presence";

type Opened = Awaited<ReturnType<typeof osApi.osCollaborators.open>>;

type PageState =
	| { status: "loading" }
	| { status: "error"; error: unknown }
	| { status: "ready"; opened: Opened }
	/** `ended`: the person had it open when their access was taken away. */
	| { status: "denied"; ended?: true }
	| { status: "archived"; workspace: ArchivedWorkspace }
	| { status: "missing" };

const SESSION_MARGIN_MS = 10_000;

type ArchivedWorkspace = { id: string; name: string; updatedAt: string };

/** Read and strip the `#share=` key so it never lingers in the address bar. */
export function takeShareKey(): string | undefined {
	const key = new URLSearchParams(window.location.hash.slice(1)).get("share");
	if (key !== null)
		window.history.replaceState(
			null,
			"",
			window.location.pathname + window.location.search,
		);
	return key ?? undefined;
}

function SharedRuntimeApp({
	workspaceId,
	app,
}: {
	workspaceId: string;
	app: Opened["apps"][number];
}) {
	const scope = useMemo(
		() => ({ workspaceId, gadgetId: app.id }),
		[workspaceId, app.id],
	);
	const client = useQuery(
		osQuery.osAppRuntime.client.queryOptions({
			input: scope,
			staleTime: 0,
		}),
	);
	const data = client.data;
	const { refetch } = client;
	const callServer = useMemo(
		() =>
			data
				? createAppRuntimeServerCall(
						{ open: osApi.osAppRuntime.open, call: osAppRuntimeCall },
						{ ...scope, revisionId: data.revisionId },
					)
				: undefined,
		[scope, data?.revisionId],
	);
	const onCall = useCallback(
		(method: unknown, args: unknown) => {
			if (!data)
				return Promise.resolve({
					ok: false as const,
					error: "not_permitted" as const,
				});
			return handleAppRuntimeCall(
				{
					context: {
						workspaceId,
						gadget: { id: app.id, name: app.name, revision: data.revision },
						role: data.role,
						settings: data.settings,
						grants: data.grants,
						capabilities: data.capabilities,
					},
					resources: [],
					readOutput: async () => {
						throw new Error("Use a granted app slot");
					},
					readSlot: async (slot) => {
						// The signed session is renewed when the app needs it, so an
						// idle app sends nothing.
						const expired =
							data.expiresAt * 1000 <= Date.now() + SESSION_MARGIN_MS;
						const current = expired
							? (await refetch({ throwOnError: true })).data
							: data;
						return osApi.osAppRuntime.readOutput({
							...scope,
							session: (current ?? data).session,
							slot,
						});
					},
					uploadWorkspacePhoto: async (file) => {
						const { uploadWorkspaceAppPhoto } =
							await import("@/lib/workspace-file-upload");
						let current = data;
						const { outputId } = await uploadWorkspaceAppPhoto(
							{ ...scope, revisionId: data.revisionId },
							file,
							async () => {
								if (current.expiresAt * 1000 > Date.now() + SESSION_MARGIN_MS)
									return current.session;
								const refreshed = (await refetch({ throwOnError: true })).data;
								if (!refreshed || refreshed.revisionId !== data.revisionId)
									throw new Error("The app changed. Reload it and try again.");
								current = refreshed;
								return current.session;
							},
						);
						return outputId;
					},
					callServer,
				},
				method,
				args,
			);
		},
		[data, workspaceId, app.id, app.name, scope, callServer, refetch],
	);
	const html = useMemo(
		() =>
			data
				? buildAppRuntimeDocument(data.files ?? { "client.js": data.client })
				: "",
		[data?.files, data?.client],
	);
	if (client.isPending) return <AppLoading />;
	if (!data)
		return (
			<LoadError
				title="This app is unavailable"
				error={client.error}
				onRetry={() => {
					void client.refetch();
				}}
				retrying={client.isFetching}
				help="Ask the person who shared it to check your access."
			/>
		);
	return (
		<>
			{client.isError ? (
				<RefreshWarning
					title="Could not refresh this app"
					onRetry={() => {
						void client.refetch();
					}}
					retrying={client.isFetching}
				/>
			) : null}
			<AppRuntimeFrame
				key={data.revisionId}
				html={html}
				title={app.name}
				onCall={onCall}
				layout="content"
				liveWorkspaceId={workspaceId}
				liveAppId={app.id}
			/>
		</>
	);
}

function RefreshWarning({
	title,
	onRetry,
	retrying,
}: {
	title: string;
	onRetry: () => void;
	retrying: boolean;
}) {
	return (
		<Alert
			variant="warning"
			data-refresh-warning
			title={title}
			description="What you see may be out of date. We will keep trying."
			action={
				<Button
					type="button"
					size="sm"
					variant="outline"
					onClick={onRetry}
					disabled={retrying}
					aria-busy={retrying}
				>
					{retrying ? "Trying again…" : "Try again"}
				</Button>
			}
		/>
	);
}

function SharedApp({
	app,
	workspaceId,
}: {
	app: Opened["apps"][number];
	workspaceId: string;
}) {
	const target = gadgetWidgetTargetFromManifest(
		app.entry
			? ({ entry: app.entry, capabilities: [] } as OsGadgetManifest)
			: null,
	);
	return (
		<section className="grid gap-2" aria-label={app.name}>
			<div className="grid gap-0.5">
				<Text as="h2" role="section" className="m-0">
					{app.name}
				</Text>
				{app.description ? (
					<Text as="p" role="body" tone="secondary" className="m-0">
						{app.description}
					</Text>
				) : null}
			</div>
			{app.entry === APP_RUNTIME_ENTRY ? (
				<SharedRuntimeApp workspaceId={workspaceId} app={app} />
			) : target ? (
				<WidgetFrame
					appSlug={target.appSlug}
					resourceUri={target.resourceUri}
					title={app.name}
				/>
			) : (
				<Text role="label" tone="secondary" className="m-0">
					This app has no view to show yet.
				</Text>
			)}
		</section>
	);
}

/**
 * An archived workspace's address. Only someone who may see the workspace
 * gets here; the server decides whether they may restore it, as it does for
 * Restore under Workspaces → Archived.
 */
function ArchivedWorkspaceNotice({
	workspace,
}: {
	workspace: ArchivedWorkspace;
}) {
	const queryClient = useQueryClient();
	const restore = useMutation({
		...osQuery.osWorkspaces.workspaces.restore.mutationOptions(),
		onSuccess: async () => {
			await Promise.allSettled([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.workspaces() }),
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.collaborators(),
				}),
			]);
			window.location.assign(`/workspace/${encodeURIComponent(workspace.id)}`);
		},
	});
	return (
		<main className="mx-auto grid min-h-dvh w-full max-w-xl place-items-center px-4">
			<div className="grid w-full gap-3">
				<Alert data-workspace-archived>
					<AlertTitle>{workspace.name} is archived</AlertTitle>
					<AlertDescription>
						Archived on{" "}
						{formatDateTime(new Date(workspace.updatedAt), {
							dateStyle: "medium",
						})}
						. Nothing was deleted. Restore it to open it again with its
						documents and apps.
					</AlertDescription>
				</Alert>
				{restore.isError ? (
					<Alert variant="destructive">
						<AlertTitle>Could not restore the workspace</AlertTitle>
						<AlertDescription>
							{errorMessage(restore.error, "Try again in a moment.")}
						</AlertDescription>
					</Alert>
				) : null}
				<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
					<Button
						loading={restore.isPending || restore.isSuccess}
						onClick={() => {
							if (restore.isPending || restore.isSuccess) return;
							restore.mutate({ workspaceId: workspace.id });
						}}
					>
						Restore workspace
					</Button>
					<Link href="/workspaces?view=archived">Workspaces → Archived</Link>
				</div>
			</div>
		</main>
	);
}

/**
 * A workspace someone shared with you. Opens it as yourself (redeeming a
 * share key from the URL fragment once), then shows only what your role
 * allows: a `use` collaborator sees the apps and nothing else.
 */
export function SharedWorkspacePage({
	workspaceId,
	wasOpen = false,
}: {
	workspaceId: string;
	/** The person was working in it until their access was refused. */
	wasOpen?: boolean;
}) {
	const [state, setState] = useState<PageState>({ status: "loading" });
	const [openingAttempt, setOpeningAttempt] = useState(0);
	const queryClient = useQueryClient();
	// The key is redeemed once; a reconnect must never silently re-redeem it.
	const opening = useRef<Promise<Opened> | null>(null);
	// Access checks refused before opening gave this person access.
	const failuresBeforeOpening = useRef(0);
	const participants = useWorkspacePresence({
		workspaceId,
		location: { surface: "canvas", selectionLabel: "Apps" },
		enabled: state.status === "ready",
	});
	// Inside a workspace route the surrounding access check holds the stream.
	const inheritedStream = useWorkspaceEventStreamOpen();
	const ownStream = useWorkspaceEventStream(
		state.status === "ready" && !inheritedStream ? workspaceId : null,
	);
	const access = useQuery(
		osQuery.osCollaborators.access.queryOptions({
			input: { workspaceId },
			enabled: state.status === "ready",
			staleTime: 0,
			refetchInterval: workspacePollMs(inheritedStream || ownStream, 3_000),
			retry: false,
		}),
	);
	useEffect(() => {
		if (state.status !== "ready") return;
		if (isWorkspaceAccessDenied(access.error)) {
			setState({ status: "denied", ended: true });
		} else if (
			!access.isError &&
			access.data &&
			access.data.role !== state.opened.role
		) {
			setState({
				status: "ready",
				opened: {
					...state.opened,
					role: access.data.role,
				},
			});
		}
	}, [access.data, access.error, access.isError, state]);

	useEffect(() => {
		let alive = true;
		const shareKey = takeShareKey();
		opening.current ??= osApi.osCollaborators.open({
			workspaceId,
			...(shareKey ? { shareKey } : {}),
		});
		opening.current.then(
			(opened) => {
				if (!alive) return;
				failuresBeforeOpening.current =
					queryClient.getQueryState(
						osQuery.osCollaborators.access.queryOptions({
							input: { workspaceId },
						}).queryKey,
					)?.errorUpdateCount ?? 0;
				setState({ status: "ready", opened });
				void queryClient.invalidateQueries({
					queryKey: osQueryKeys.collaborators(),
				});
			},
			(error: unknown) => {
				if (!alive) return;
				if (!isNotFoundError(error)) {
					setState(
						isWorkspaceAccessDenied(error)
							? { status: "denied" }
							: { status: "error", error },
					);
					return;
				}
				// Opening answers "not found" for an archived workspace too. The
				// workspace read tells the two apart, and answers "not found"
				// itself for a workspace this person may not see.
				osApi.osWorkspaces.workspaces.get({ workspaceId }).then(
					({ workspace }) => {
						if (!alive) return;
						setState(
							workspace.status === "archived"
								? { status: "archived", workspace }
								: { status: "missing" },
						);
					},
					(error: unknown) => {
						if (!alive) return;
						setState(
							isWorkspaceAccessDenied(error)
								? { status: "missing" }
								: { status: "error", error },
						);
					},
				);
			},
		);
		return () => {
			alive = false;
		};
	}, [workspaceId, queryClient, openingAttempt]);

	const closed = ["archived", "missing", "denied"].includes(state.status);
	useEffect(() => {
		if (closed) showUnsavedWords();
	}, [closed]);

	if (state.status === "loading") {
		return (
			<main className="grid min-h-dvh place-items-center p-4">
				<LoadingArea label="Opening workspace" />
			</main>
		);
	}
	if (state.status === "archived")
		return <ArchivedWorkspaceNotice workspace={state.workspace} />;
	if (state.status === "error") {
		return (
			<main className="mx-auto grid min-h-dvh w-full max-w-xl place-items-center px-4">
				<LoadError
					title="Could not open the workspace"
					error={state.error}
					onRetry={() => {
						opening.current = null;
						setState({ status: "loading" });
						setOpeningAttempt((attempt) => attempt + 1);
					}}
				/>
			</main>
		);
	}
	if (state.status !== "ready") {
		const ended = wasOpen || (state.status === "denied" && state.ended);
		return (
			<main className="mx-auto grid min-h-dvh w-full max-w-xl place-items-center px-4">
				<Alert variant="destructive" data-access-denied>
					<AlertTitle>
						{state.status === "missing"
							? "This workspace doesn't exist"
							: ended
								? "Your access to this workspace ended"
								: "You don't have access"}
					</AlertTitle>
					<AlertDescription>
						{state.status === "missing"
							? "It may have been deleted, or the link may be wrong."
							: ended
								? "What you saved is still in the workspace. Ask the owner to let you in again."
								: "Ask the owner to let you in."}
					</AlertDescription>
					{state.status === "denied" ? (
						<div className="mt-3">
							<AskForAccess target={{ workspaceId, role: "use" }} />
						</div>
					) : (
						<div className="mt-3">
							<Link
								variant="plain"
								href="/workspaces"
								className={buttonVariants({ variant: "outline", size: "sm" })}
							>
								Go to workspaces
							</Link>
						</div>
					)}
				</Alert>
			</main>
		);
	}
	if (
		!access.data &&
		(access.isError ||
			(access.isPending &&
				access.errorUpdateCount > failuresBeforeOpening.current))
	) {
		return (
			<main className="mx-auto grid min-h-dvh w-full max-w-xl place-items-center px-4">
				<LoadError
					title="Could not verify workspace access"
					error={access.error}
					onRetry={() => access.refetch()}
					retrying={access.isFetching}
				/>
			</main>
		);
	}
	const { opened } = state;
	return (
		<main className="mx-auto flex min-h-dvh w-full max-w-5xl flex-col gap-6 px-4 py-4 sm:px-6 sm:py-6">
			<header className="flex flex-wrap items-center gap-x-3 gap-y-2">
				<div className="grid min-w-0 flex-1 gap-0.5">
					<Text as="h1" role="title" className="m-0 truncate">
						{opened.workspace.title}
					</Text>
					<Text as="p" role="label" tone="secondary" className="m-0">
						{opened.workspace.ownerName
							? `Shared by ${opened.workspace.ownerName}`
							: "Shared with you"}{" "}
						· opened with your own Tedix sign-in
					</Text>
				</div>
				<CanvasPresence participants={participants} />
				<Badge variant="secondary">
					<ShieldCheck size={13} /> {ROLE_LABEL[opened.role]}
				</Badge>
				{opened.role === "build" ? (
					<Button
						size="sm"
						onClick={() =>
							window.location.assign(
								`/workspace/${encodeURIComponent(opened.workspace.id)}`,
							)
						}
					>
						Open workspace <ArrowRight size={14} />
					</Button>
				) : null}
			</header>
			{access.isError && access.data ? (
				<RefreshWarning
					title="Could not verify workspace access"
					onRetry={() => {
						void access.refetch();
					}}
					retrying={access.isFetching}
				/>
			) : null}
			{opened.role === "use" ? (
				<div className="grid justify-items-start gap-2">
					<Text role="label" tone="secondary" className="m-0">
						You can use the apps and read the files here. To edit, comment or
						chat, you need “Can build”
						{opened.workspace.ownerName
							? ` from ${opened.workspace.ownerName}`
							: ""}
						.
					</Text>
					{opened.mayAskForMore ? (
						<AskForAccess
							target={{ workspaceId, role: "build" }}
							label="Ask for “Can build”"
						/>
					) : null}
				</div>
			) : null}
			{opened.apps.length === 0 ? (
				<Text role="body" tone="secondary" className="m-0">
					Nothing to show here yet.
				</Text>
			) : (
				opened.apps.map((app) => (
					<SharedApp
						key={`${opened.role}:${app.id}`}
						app={app}
						workspaceId={workspaceId}
					/>
				))
			)}
		</main>
	);
}
