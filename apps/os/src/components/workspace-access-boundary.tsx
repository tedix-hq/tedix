import { WarningCircle } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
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
	WORKSPACE_STREAM_FALLBACK_MS,
	WorkspaceEventStreamProvider,
	useWorkspaceEventStream,
} from "@/lib/workspace-event-stream";

const SharedWorkspacePage = lazy(async () => ({
	default: (await import("@/components/shared-workspace-page"))
		.SharedWorkspacePage,
}));

/**
 * A permission change must close the editors within a few seconds. While the
 * workspace event stream is open, the stream refetches the check the moment
 * access changes, and a refused stream rechecks at once, so the interval is
 * only a slow fallback (`WORKSPACE_STREAM_FALLBACK_MS`). Without the stream the
 * check stays frequent. It also runs on focus and when the browser comes back
 * online.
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
	const streamOpen = useWorkspaceEventStream(workspaceId);
	const access = useQuery(
		osQuery.osCollaborators.access.queryOptions({
			enabled: !agent,
			input: { workspaceId },
			staleTime: 0,
			refetchInterval: streamOpen
				? WORKSPACE_STREAM_FALLBACK_MS
				: WORKSPACE_ACCESS_CHECK_MS,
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
	// A refused check with nothing loaded goes back to "pending" on every
	// recheck. The refused page stays up through those rechecks, or it would
	// blink and reopen every few seconds; only a verified check replaces it.
	const refusedWorkspace = useRef<string | null>(null);
	useEffect(() => {
		if (verified) {
			retainedWorkspace.current = workspaceId;
			refusedWorkspace.current = null;
		}
		if (denied) {
			if (retainedWorkspace.current === workspaceId) disposeOsCapabilities();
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
				<SharedWorkspacePage workspaceId={workspaceId} />
			</Suspense>
		);
	if (!verified && retainedWorkspace.current !== workspaceId) {
		if (
			access.isError ||
			access.isPaused ||
			(access.isPending && access.errorUpdateCount > 0)
		) {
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
					className="fixed right-4 bottom-4 z-50 flex items-center gap-2 !rounded-full py-1 pr-1 pl-3"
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
						Retry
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
			<section
				aria-atomic="true"
				aria-describedby={descriptionId}
				aria-labelledby={titleId}
				aria-live="polite"
				className="w-full max-w-md rounded-2xl border border-kumo-line bg-kumo-base px-6 py-8 text-center"
			>
				<div className="mx-auto flex size-10 items-center justify-center rounded-lg border border-kumo-line bg-kumo-tint text-kumo-subtle">
					<WarningCircle aria-hidden size={20} weight="bold" />
				</div>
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
			</section>
		</div>
	);
}
