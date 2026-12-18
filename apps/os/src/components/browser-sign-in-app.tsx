import { formatDateTime } from "@/lib/time";
import { useState } from "react";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { BrowserSignInConfig } from "@tedix/api-contract/schemas/os-browser-sign-in";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Skeleton } from "@/components/kumo/skeleton";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { memberDirectoryQueryOptions } from "@/lib/query-options/admin";
import { useTediName } from "@/lib/use-tedi-names";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

const formatTime = (iso: string) =>
	formatDateTime(new Date(iso), {
		dateStyle: "medium",
		timeStyle: "short",
	});

function useApproverName(principal: string | null | undefined) {
	const organizationId = useOsOperationalContext().data?.organization.id;
	const enabled = Boolean(organizationId && principal);
	const members = useInfiniteQuery({
		...memberDirectoryQueryOptions(organizationId ?? "", "active"),
		enabled,
		staleTime: 60_000,
	});
	const member = members.data?.pages
		.flatMap((page) => page.data)
		.find((m) => m.userId === principal || m.descopeUserId === principal);
	useLoadRemainingPages({
		...members,
		hasNextPage: enabled && !member && members.hasNextPage,
	});

	if (!enabled || members.isError) return "Unknown approver";
	if (member) return member.name || member.email || "Unknown approver";
	if (members.isPending || members.hasNextPage) return "Looking up approver…";
	return "Unknown approver";
}

export function BrowserSignInApp({ config }: { config: BrowserSignInConfig }) {
	const cache = useQueryClient();
	const tediName = useTediName(config.tediId) ?? "This tedi";
	const options = osQuery.tediApprovals.getBrowserLoginSession.queryOptions({
		input: { tediId: config.tediId },
	});
	// The tedi ends an expired sign-in when it is next read, so poll gently.
	const session = useQuery({ ...options, refetchInterval: 60_000 });
	const login = session.data?.login ?? null;
	const approver = useApproverName(login?.principal);
	const [confirming, setConfirming] = useState(false);
	const end = useMutation({
		mutationFn: () =>
			osApi.tediApprovals.endBrowserLoginSession({ tediId: config.tediId }),
		onSuccess: () => {
			setConfirming(false);
			cache.setQueryData(options.queryKey, { login: null });
		},
	});
	return (
		<PageSection aria-label="Browser sign-in">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Browser sign-in</SectionTitle>
					<SectionDescription>
						{tediName} can reuse a sign-in a person completed in its browser
						until it expires. End it to discard the browser's cookies; the tedi
						must then ask for a new takeover to sign in again.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{session.isPending ? (
				<div
					role="status"
					aria-label="Checking the browser sign-in"
					className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-3"
				>
					{["w-24", "w-40", "w-32", "w-36"].map((width) => (
						<div key={width} className="contents">
							<Skeleton className="h-4 w-20" />
							<Skeleton className={`h-4 ${width}`} />
						</div>
					))}
				</div>
			) : session.isError ? (
				<LoadError
					title="The browser sign-in couldn't be checked"
					error={session.error}
					onRetry={() => session.refetch()}
					retrying={session.isFetching}
				/>
			) : !login ? (
				<p role="status">
					{end.isSuccess
						? "Sign-in ended. The browser and its cookies were discarded."
						: `${tediName} has no active browser sign-in.`}
				</p>
			) : (
				<div className="grid gap-3">
					<dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2">
						<dt>Approved by</dt>
						<dd>{approver}</dd>
						<dt>Sites</dt>
						<dd>
							{login.siteHosts.length > 0
								? login.siteHosts.join(", ")
								: "Not recorded"}
						</dd>
						<dt>Approved</dt>
						<dd>{formatTime(login.approvedAt)}</dd>
						<dt>Expires</dt>
						<dd>{formatTime(login.expiresAt)}</dd>
						{login.reason ? (
							<>
								<dt>Reason</dt>
								<dd>{login.reason}</dd>
							</>
						) : null}
					</dl>
					<div>
						<Button
							variant="destructive"
							onClick={() => {
								end.reset();
								setConfirming(true);
							}}
						>
							End session
						</Button>
					</div>
				</div>
			)}
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title="End this browser sign-in?"
				description={`${tediName}'s browser and its cookies will be discarded. The tedi must ask for a new takeover to sign in again.`}
				confirmLabel="End session"
				pendingLabel="Ending session…"
				retryLabel="Try again"
				destructive
				isPending={end.isPending}
				error={end.isError ? end.error : null}
				onConfirm={() => end.mutate()}
			/>
		</PageSection>
	);
}
