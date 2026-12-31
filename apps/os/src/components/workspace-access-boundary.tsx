import { WarningCircle } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	lazy,
	Suspense,
	useContext,
	useEffect,
	useId,
	useRef,
	type ReactNode,
} from "react";
import { disposeOsCapabilities } from "@/lib/capability-lifecycle";
import { Text } from "@/components/kumo/text";
import { Button, buttonVariants } from "@/components/kumo/button";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import {
	WorkspaceVerificationPausedContext,
	isWorkspaceAccessDenied,
} from "@/lib/workspace-verification";
import { osQuery } from "@/lib/os-query-options";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { CanvasPending } from "@/routes/-pending";
import {
	WorkspaceEventStreamProvider,
	useWorkspaceEventStream,
	workspacePollMs,
} from "@/lib/workspace-event-stream";

const SharedWorkspacePage = lazy(async () => ({
	default: (await import("@/components/shared-workspace-page"))
		.SharedWorkspacePage,
}));

/**
 * A permission change must close the editors within a few seconds. While the
 * workspace event stream is open, the server watches access on it: the stream
 * refetches the check the moment access changes, and a refused stream rechecks
 * at once, so nothing polls. Without the stream the check stays frequent. It
 * also runs on focus and when the browser comes back online.
 */
export const WORKSPACE_ACCESS_CHECK_MS = 3_000;

/**
 * A clear denial retires mounted editors and chat at once. A transient
 * failure keeps an already verified workspace open while the check retries.
 */
export function WorkspaceAccessBoundary({
	workspaceId,
	children,
}: {
	workspaceId: string;
	children: ReactNode;
}) {
	const retainedWorkspace = useRef<string | null>(null);
	// A verified agent session has no collaborator role. The OS opened this
	// Workspace for it only after the gateway allowed the agent to read it, and
	// it answers only the agent's own reads, so the Workspace opens read-only.
	const agent = useContext(OsIdentityContext)?.agentSession === true;
	const streamOpen = useWorkspaceEventStream(agent ? null : workspaceId);
	const queryClient = useQueryClient();
	// The route already asks for access at the click. If that early check fails,
	// the page still asks for itself, so only failures beyond this count show
	// the error card.
	const earlyFailures = useRef({ workspaceId: "", count: 0 });
	if (earlyFailures.current.workspaceId !== workspaceId) {
		const early = queryClient.getQueryState(
			osQuery.osCollaborators.access.queryOptions({ input: { workspaceId } })
				.queryKey,
		);
		earlyFailures.current = {
			workspaceId,
			count:
				(early?.errorUpdateCount ?? 0) +
				(early && early.fetchStatus !== "idle" ? 1 : 0),
		};
	}
	const access = useQuery(
		osQuery.osCollaborators.access.queryOptions({
			enabled: !agent,
			input: { workspaceId },
			staleTime: 0,
			// Once refused, the stream's own retries notice restored access.
			refetchInterval: (query) =>
				isWorkspaceAccessDenied(query.state.error)
					? false
					: // The stream reports changes, not that a failing server is back.
						workspacePollMs(
							streamOpen && query.state.status !== "error",
							WORKSPACE_ACCESS_CHECK_MS,
						),
			refetchOnWindowFocus: true,
			refetchOnReconnect: true,
			retry: (failures, error) =>
				retainedWorkspace.current === workspaceId &&
				!isWorkspaceAccessDenied(error) &&
				failures < 3,
			retryDelay: (attempt) => Math.min(8_000, 1_000 * 2 ** attempt),
		}),
	);

	const verified =
		!access.isError &&
		access.isFetchedAfterMount &&
		access.data?.role === "build";
	const denied = access.isError
		? isWorkspaceAccessDenied(access.error)
		: access.isFetchedAfterMount &&
			access.data !== undefined &&
			access.data.role !== "build";
	const failed = access.errorUpdateCount > earlyFailures.current.count;
	// The page joined the early check while it was still running, and it failed.
	const askAgain =
		!agent &&
		access.isError &&
		access.fetchStatus === "idle" &&
		!denied &&
		!failed;
	const { refetch } = access;
	useEffect(() => {
		if (askAgain) void refetch();
	}, [askAgain, refetch]);
	// What failed along with the check is read again once the check passes, so
	// the page's error notices clear without a click.
	const interrupted = access.isError && !denied;
	const wasInterrupted = useRef(false);
	useEffect(() => {
		if (interrupted) wasInterrupted.current = true;
		else if (verified && wasInterrupted.current) {
			wasInterrupted.current = false;
			void queryClient.refetchQueries({
				type: "active",
				predicate: ({ state }) =>
					state.status === "error" && !isWorkspaceAccessDenied(state.error),
			});
		}
	}, [interrupted, verified, queryClient]);
	// A refused check with nothing loaded goes back to "pending" on every
	// recheck. The refused page stays up through those rechecks, or it would
	// blink and reopen every few seconds; only a verified check replaces it.
	const refusedWorkspace = useRef<string | null>(null);
	// Refused after it was open here, so the page can say that access ended.
	const endedWorkspace = useRef<string | null>(null);
	useEffect(() => {
		if (verified) {
			retainedWorkspace.current = workspaceId;
			refusedWorkspace.current = null;
			endedWorkspace.current = null;
		}
		if (denied) {
			if (retainedWorkspace.current === workspaceId) {
				disposeOsCapabilities();
				endedWorkspace.current = workspaceId;
			}
			retainedWorkspace.current = null;
			refusedWorkspace.current = workspaceId;
		}
	}, [denied, verified, workspaceId]);
	if (agent)
		return (
			<WorkspaceVerificationPausedContext.Provider value>
				<WorkspaceEventStreamProvider value={streamOpen}>
					{children}
				</WorkspaceEventStreamProvider>
			</WorkspaceVerificationPausedContext.Provider>
		);
	if (denied || (!verified && refusedWorkspace.current === workspaceId))
		return (
			<Suspense fallback={<CanvasPending embedded />}>
				<WorkspaceEventStreamProvider value={streamOpen}>
					<SharedWorkspacePage
						workspaceId={workspaceId}
						wasOpen={[
							retainedWorkspace.current,
							endedWorkspace.current,
						].includes(workspaceId)}
					/>
				</WorkspaceEventStreamProvider>
			</Suspense>
		);
	// Offline, a workspace this tab already verified opens again from what the
	// tab holds, as one that stayed open does. Nothing new can be read or saved,
	// and the check runs again with the connection.
	const offlineReturn = !navigator.onLine && access.data?.role === "build";
	if (offlineReturn && !denied) retainedWorkspace.current = workspaceId;
	if (!verified && retainedWorkspace.current !== workspaceId) {
		if (access.isPaused || failed) {
			return (
				<WorkspaceOpenError
					retrying={access.isFetching}
					onRetry={() => void access.refetch()}
				/>
			);
		}
		return <CanvasPending embedded />;
	}
	// Editing, chat and live sync carry on; only repository saves read this
	// and wait for a fresh check.
	const paused = !verified;
	return (
		<WorkspaceVerificationPausedContext.Provider value={paused}>
			<WorkspaceEventStreamProvider value={streamOpen}>
				{children}
			</WorkspaceEventStreamProvider>
			{paused && (
				<Surface
					variant="raised"
					role="status"
					data-workspace-access-unverified
					className="fixed right-4 bottom-4 z-50 max-md:top-32 max-md:bottom-auto flex items-center gap-2 !rounded-full py-1 pr-1 pl-3"
				>
					<Text as="span" className="type-tedix-caption">
						{access.isFetching ? "Reconnecting…" : "Connection lost"}
					</Text>
					<Button
						variant="ghost"
						size="sm"
						loading={access.isFetching}
						onClick={() => void access.refetch()}
					>
						Try again
					</Button>
				</Surface>
			)}
		</WorkspaceVerificationPausedContext.Provider>
	);
}

function WorkspaceOpenError({
	retrying,
	onRetry,
}: {
	retrying: boolean;
	onRetry: () => void;
}) {
	const titleId = useId();
	const descriptionId = useId();
	const titleRef = useRef<HTMLHeadingElement>(null);
	useEffect(() => titleRef.current?.focus(), []);

	return (
		<div className="flex min-h-full w-full items-center justify-center bg-kumo-base px-6 py-12">
			<Surface
				tier="panel"
				render={<section />}
				aria-atomic="true"
				aria-describedby={descriptionId}
				aria-labelledby={titleId}
				aria-live="polite"
				className="w-full max-w-md px-6 py-8 text-center"
			>
				<IconFrame size="lg" className="mx-auto">
					<WarningCircle aria-hidden size={20} weight="bold" />
				</IconFrame>
				<Text
					as="h1"
					role="dialog"
					weight="semibold"
					id={titleId}
					ref={titleRef}
					tabIndex={-1}
					className="mt-5 outline-none"
				>
					We couldn't load this workspace
				</Text>
				<Text tone="secondary" id={descriptionId} className="mt-2">
					Try again. If the problem continues, return to your workspaces.
				</Text>
				<div className="mt-6 flex flex-wrap items-center justify-center gap-2">
					<Link
						variant="plain"
						href="/workspaces"
						className={buttonVariants({ variant: "secondary" })}
					>
						Go to workspaces
					</Link>
					<Button loading={retrying} onClick={onRetry}>
						Try again
					</Button>
				</div>
			</Surface>
		</div>
	);
}
