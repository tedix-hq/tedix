import { LoadError } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";
import { orpcErrorCode } from "@/lib/orpc-error";
import { shareInviteesQueryOptions } from "@/lib/query-options/workspaces";
import { absoluteTime } from "@/lib/time";
import { useQuery } from "@tanstack/react-query";

/**
 * How often a link for the organization or for anyone was opened, and for an
 * organization link which colleagues. Shown to the people who may change who
 * the link reaches; for anyone else the server refuses and this stays empty.
 */
export function ShareLinkOpens({ shareId }: { shareId: string }) {
	const query = useQuery({
		...shareInviteesQueryOptions(shareId),
		// Opens happen while the dialog is closed.
		refetchOnMount: "always",
		retry: false,
	});
	const history = query.data?.openHistory;
	if (query.isError) {
		const code = orpcErrorCode(query.error);
		return code === "FORBIDDEN" || code === "NOT_FOUND" ? null : (
			<LoadError
				title="Couldn't load how often this link was opened"
				error={query.error}
				onRetry={() => query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	if (!history) return null;
	const { count, lastOpenedAt, colleagues } = history;
	return (
		<section className="grid gap-1" aria-label="Link opens" data-share-opens>
			<Text as="p" role="label" tone="secondary" className="m-0">
				{lastOpenedAt ? (
					<>
						Opened {count === 1 ? "once" : `${count} times`} · last{" "}
						<time dateTime={lastOpenedAt}>{absoluteTime(lastOpenedAt)}</time>
					</>
				) : (
					"Not opened yet."
				)}
			</Text>
			{colleagues?.length ? (
				<ul
					className="m-0 grid max-h-40 list-none gap-1 overflow-y-auto p-0"
					aria-label="Colleagues who opened it"
				>
					{colleagues.map((person) => (
						<li key={person.email}>
							<Text as="p" role="body" className="m-0 wrap-anywhere">
								{person.name ?? person.email}
								{person.count > 1 ? ` · ${person.count} times` : ""} ·{" "}
								<time dateTime={person.lastOpenedAt}>
									{absoluteTime(person.lastOpenedAt)}
								</time>
							</Text>
						</li>
					))}
				</ul>
			) : null}
		</section>
	);
}
