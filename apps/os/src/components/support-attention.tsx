import { LIVE_QUERY_META } from "@/lib/live-meta";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { osQuery } from "@/lib/os-query-options";
import { osApi } from "@/lib/api";
import { LoadingArea } from "@/components/loading-area";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardHeader,
	CardTitle,
	CardContent,
} from "@/components/kumo/card";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { useOsFormattingPreferences } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { SupportEscalate } from "@/components/support-escalate";
import { absoluteTime } from "@/lib/time";

export function SupportAttention() {
	useOsFormattingPreferences();
	const cache = useQueryClient(),
		[staff, setStaff] = useState(false);
	const mine = useQuery({
		...osQuery.support.mine.queryOptions({ input: { limit: 50 } }),
		meta: LIVE_QUERY_META,
		retry: false,
	});
	const showQueue = staff && mine.data?.canReview === true;
	const queue = useQuery({
		...osQuery.support.queue.queryOptions({
			input: { limit: 100, includeClosed: false },
		}),
		enabled: showQueue,
		meta: LIVE_QUERY_META,
		retry: false,
	});
	const publish = useMutation({
		mutationFn: (input: {
			ticketId: string;
			expectedVersion: number;
			idempotencyKey: string;
		}) => osApi.support.publish(input),
		onSuccess: () =>
			cache.invalidateQueries({
				queryKey: osQuery.support.key({ type: "query" }),
			}),
	});
	const items = showQueue
		? (queue.data ?? []).map((row) => row.receipt)
		: (mine.data?.items ?? []);
	const activeQuery = showQueue ? queue : mine;
	return (
		<Card>
			<CardHeader>
				<CardTitle>Support</CardTitle>
				{mine.data?.canReview ? (
					<Button variant="ghost" onClick={() => setStaff(!staff)}>
						{staff ? "My tickets" : "Review support queue"}
					</Button>
				) : null}
			</CardHeader>
			<CardContent className="grid gap-4">
				{activeQuery.isError ? (
					<LoadError
						title={
							showQueue
								? "The support queue could not be loaded"
								: "Support tickets could not be loaded"
						}
						error={activeQuery.error}
						onRetry={activeQuery.refetch}
						retrying={activeQuery.isFetching}
					/>
				) : null}
				{showQueue && publish.isError ? (
					<p role="alert">
						{errorMessage(
							publish.error,
							"The support answer could not be published.",
						)}
					</p>
				) : null}
				{items.map((row) => {
					const staffTicket = showQueue
						? queue.data?.find((x) => x.receipt.ticketId === row.ticketId)
						: null;
					const draft = staffTicket?.draft;
					return (
						<article key={row.ticketId} className="grid gap-1">
							<Link
								href={
									staffTicket
										? `/work/items/${staffTicket.mirrorWorkItemId}`
										: row.statusUrl
								}
							>
								{row.title}
							</Link>
							<Text tone="secondary">
								{row.owner} · {row.status} · waiting on {row.waitingOn} · next
								update {absoluteTime(row.nextUpdateDue)} ·{" "}
								{row.reporterVerification}
							</Text>
							{row.publicUpdates.at(-1) ? (
								<p>{row.publicUpdates.at(-1)?.body}</p>
							) : null}
							{draft ? (
								<>
									<strong>Draft — not sent</strong>
									<p>{draft.body}</p>
									<p>{draft.nextStep}</p>
									{draft.evidence.map((ref) => (
										<Text key={ref}>{ref}</Text>
									))}
									<Button
										disabled={publish.isPending}
										onClick={() =>
											publish.mutate({
												ticketId: row.ticketId,
												expectedVersion: row.version,
												idempotencyKey: `publish:${row.ticketId}:${row.version}`,
											})
										}
									>
										Publish this answer to the reporter
									</Button>
								</>
							) : null}
							{staffTicket ? (
								<SupportEscalate
									ticketId={row.ticketId}
									version={row.version}
									escalationWorkItemId={staffTicket.escalationWorkItemId}
									interactionId={staffTicket.interactionId}
								/>
							) : null}
						</article>
					);
				})}
				{activeQuery.isPending ? (
					<LoadingArea className="h-24" label="Loading tickets" />
				) : !activeQuery.isError && !items.length ? (
					<Text tone="secondary">No support tickets to review.</Text>
				) : null}
				{items.length === (showQueue ? 100 : 50) ? (
					<Text tone="secondary">
						Showing the first page. Open the Support project for the complete
						Work history.
					</Text>
				) : null}
			</CardContent>
		</Card>
	);
}
