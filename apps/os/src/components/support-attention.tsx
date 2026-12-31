import { LIVE_QUERY_META } from "@/lib/live-meta";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { SupportReport } from "@tedix/api-contract/schemas/support";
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
import { supportStatusLabel } from "@/lib/support-copy";
import { germanCopy } from "@/shared/os-copy-de";

const waitingOn = {
	support: ["Waiting on support", "Wartet auf den Support"],
	admin: ["Waiting on an admin", "Wartet auf die Administration"],
	reporter: ["Waiting on you", "Wartet auf deine Rückmeldung"],
	none: ["No response needed", "Keine Rückmeldung nötig"],
} satisfies Record<string, [string, string]>;

const verification = {
	unconfirmed: ["No retest result yet", "Noch kein Testergebnis"],
	unblocked: ["Retest succeeded", "Erneuter Test erfolgreich"],
	"still-blocked": ["Still blocked", "Problem besteht weiterhin"],
} satisfies Record<string, [string, string]>;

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
						{staff
							? germanCopy("My tickets", "Meine Anfragen")
							: germanCopy(
									"Review support queue",
									"Support-Warteschlange prüfen",
								)}
					</Button>
				) : null}
			</CardHeader>
			<CardContent className="grid gap-4">
				{activeQuery.isError ? (
					<LoadError
						title={
							showQueue
								? germanCopy(
										"The support queue could not be loaded",
										"Die Support-Warteschlange konnte nicht geladen werden",
									)
								: germanCopy(
										"Support tickets could not be loaded",
										"Die Supportanfragen konnten nicht geladen werden",
									)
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
					const reply = row.publicUpdates.at(-1);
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
								{row.owner} · {supportStatusLabel(row.status)} ·{" "}
								{germanCopy(...waitingOn[row.waitingOn])} ·{" "}
								{germanCopy("Next update:", "Nächste Rückmeldung:")}{" "}
								{absoluteTime(row.nextUpdateDue)} ·{" "}
								{germanCopy(...verification[row.reporterVerification])}
							</Text>
							{row.diagnosticsUntil ? (
								<SupportDiagnostics
									key={row.diagnosticsUntil}
									ticketId={row.ticketId}
									until={row.diagnosticsUntil}
									staff={!!staffTicket}
								/>
							) : null}
							{reply ? (
								<div className="grid gap-1 [overflow-wrap:anywhere]">
									<p lang={row.language}>{reply.body}</p>
									<p>
										{germanCopy("Next step:", "Nächster Schritt:")}{" "}
										<span lang={row.language}>{reply.nextStep}</span>
									</p>
								</div>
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
					<LoadingArea
						className="h-24"
						label={germanCopy("Loading tickets", "Anfragen werden geladen")}
					/>
				) : !activeQuery.isError && !items.length ? (
					<Text tone="secondary">
						{germanCopy(
							"No support tickets to review.",
							"Keine Supportanfragen vorhanden.",
						)}
					</Text>
				) : null}
				{items.length === (showQueue ? 100 : 50) ? (
					<Text tone="secondary">
						{germanCopy(
							"Showing the first page. Open the Support project for the complete Work history.",
							"Hier siehst du die erste Seite. Den vollständigen Verlauf findest du im Supportprojekt.",
						)}
					</Text>
				) : null}
			</CardContent>
		</Card>
	);
}

// Fetch a snapshot only when a support reviewer opens it. Keep it out of the
// shared query cache and clear the rendered details at the access deadline.
function SupportDiagnostics({
	ticketId,
	until,
	staff,
}: {
	ticketId: string;
	until: string;
	staff: boolean;
}) {
	const [snapshot, setSnapshot] = useState<SupportReport["diagnostics"]>();
	const [expired, setExpired] = useState(false);
	const [failed, setFailed] = useState(false);
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		const timer = window.setTimeout(
			() => {
				setExpired(true);
				setSnapshot(undefined);
			},
			Math.max(0, Date.parse(until) - Date.now()),
		);
		return () => window.clearTimeout(timer);
	}, [until]);
	if (expired || Date.parse(until) <= Date.now()) return null;
	async function read() {
		setBusy(true);
		try {
			const result = await osApi.support.get({ ticketId });
			const data = result.report.diagnostics;
			if (!data || data.expiresAt !== until || Date.parse(until) <= Date.now())
				setExpired(true);
			else setSnapshot(data);
			setFailed(false);
		} catch {
			setFailed(true);
		} finally {
			setBusy(false);
		}
	}
	return (
		<div className="grid gap-1">
			<Text role="caption" tone="secondary">
				{germanCopy(
					"Support can view diagnostics until",
					"Der Support kann die Diagnosedaten einsehen bis",
				)}{" "}
				{absoluteTime(until)}.
			</Text>
			{staff && !snapshot ? (
				<Button variant="secondary" loading={busy} onClick={() => void read()}>
					{failed ? "Retry diagnostics" : "View diagnostics"}
				</Button>
			) : null}
			{snapshot ? (
				<Text role="body">
					{snapshot.online ? "Online" : "Offline"} · Cookies{" "}
					{snapshot.cookiesEnabled ? "enabled" : "disabled"} · {snapshot.layout}{" "}
					layout · Failed requests:{" "}
					{snapshot.failedRequests === 100 ? "100+" : snapshot.failedRequests}
				</Text>
			) : null}
		</div>
	);
}
