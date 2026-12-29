import { Check } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	PageSection,
	SectionActions,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { WorkHandInSendBack } from "@/components/work-hand-in-send-back";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { MutationError } from "./work-operations-shared";

type HandedInRow = Awaited<
	ReturnType<typeof osApi.workItems.list>
>["data"][number];

/** Handed-in Work this person can finish or send back. */
export function HandedInCards({ rows }: { rows: readonly HandedInRow[] }) {
	const client = useQueryClient();
	const approve = useMutation({
		mutationFn: ({ id, version }: HandedInRow) =>
			osApi.workItems.complete({ id, expectedHandInVersion: version }),
		onSuccess: () =>
			client.invalidateQueries({
				queryKey: osQuery.workItems.key(),
			}),
	});
	return (
		<PageSection aria-labelledby="handed-in-title">
			<SectionTitle id="handed-in-title">
				Results awaiting your approval
			</SectionTitle>
			<Collection aria-labelledby="handed-in-title">
				{rows.map((item) => (
					<li className="grid gap-3 p-4" data-approval-card="" key={item.id}>
						<SectionActions>
							<Badge variant="secondary">Waiting for approval</Badge>
							{item.reviewDueAt ? (
								<Badge
									title={`Due ${absoluteTime(item.reviewDueAt)}`}
									variant="outline"
								>
									<time dateTime={item.reviewDueAt}>
										due {relativeTime(item.reviewDueAt)}
									</time>
								</Badge>
							) : null}
						</SectionActions>
						<Text as="h3" className="m-0 break-words" role="body" tone="strong">
							<Link variant="record" href={`/work/items/${item.id}`}>
								{item.title}
							</Link>
						</Text>
						<Text as="p" className="m-0" role="body">
							{typeof item.metadata?.humanHandInNote === "string" && (
								<span className="block">{item.metadata.humanHandInNote}</span>
							)}
							<span className="text-kumo-subtle">If you approve: </span>
							the Work is completed and dependent items are released.
						</Text>
						<SectionActions>
							<Button
								disabled={approve.isPending}
								icon={<Check size={14} />}
								onClick={() => approve.mutate(item)}
							>
								{item.executorType === "human" ? "Finish task" : "Approve"}
							</Button>
							<WorkHandInSendBack
								key={item.version}
								itemId={item.id}
								version={item.version}
								disabled={approve.isPending}
							/>
							<Button
								render={<Link href={`/work/items/${item.id}`} />}
								variant="secondary"
							>
								Open
							</Button>
						</SectionActions>
					</li>
				))}
			</Collection>
			<MutationError error={approve.error} />
		</PageSection>
	);
}
