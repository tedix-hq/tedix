import { CaretRight, FlowArrow } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { SkillChip } from "@/components/skill-chip";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { skillPromotionRequestsQueryOptions } from "@/lib/query-options/skills";
import { absoluteTime, relativeTime } from "@/lib/time";
import { workHref } from "@/lib/work-home-search";

/**
 * Flow drafts whose authors asked owners to keep them (flow.promote). Only
 * people who can decide approvals get rows; the decision itself happens in
 * Work › Needs you.
 */
export function SkillPromotionRequests() {
	useOsFormattingPreferences();
	const requests = useQuery({
		...skillPromotionRequestsQueryOptions(),
		staleTime: 60_000,
	});
	if (requests.isError) {
		return (
			<section
				aria-labelledby="skill-promotion-requests"
				className="grid gap-2"
			>
				<Text as="h2" role="section" id="skill-promotion-requests">
					Waiting for your review
				</Text>
				<LoadError
					title="Review requests could not be read"
					error={requests.error}
					onRetry={() => void requests.refetch()}
					retrying={requests.isFetching}
				/>
			</section>
		);
	}
	const rows = (requests.data?.data ?? []).filter(
		(request) => request.actionType === "skill_draft_promotion",
	);
	if (rows.length === 0) return null;
	return (
		<section aria-labelledby="skill-promotion-requests" className="grid gap-2">
			<Text as="h2" role="section" id="skill-promotion-requests">
				Waiting for your review
			</Text>
			<Collection>
				{rows.map((request) => {
					const payload = request.payload ?? {};
					const runs =
						typeof payload.completedRuns === "number"
							? payload.completedRuns
							: null;
					return (
						<li key={request.id} className="min-w-0">
							<Link
								variant="collection"
								href={workHref({
									tab: "needs-you",
									type: "approvals",
									approval: request.id,
								})}
								className="flex min-h-16 w-full min-w-0 items-start gap-3! px-4 py-3"
							>
								<IconFrame aria-hidden>
									<FlowArrow size={18} />
								</IconFrame>
								<span className="grid min-w-0 flex-1 gap-1">
									<span className="flex min-w-0 items-center gap-2">
										<Text
											as="strong"
											role="body"
											weight="medium"
											className="min-w-0 truncate"
										>
											Keep a flow draft as a skill
										</Text>
										<SkillChip tone="warn">Pending</SkillChip>
									</span>
									<Text
										as="span"
										role="label"
										tone="secondary"
										className="max-sm:wrap-anywhere"
									>
										{request.description}
									</Text>
									<Text as="span" role="label" tone="secondary">
										{runs !== null
											? `${formatCount(runs)} completed runs · `
											: null}
										asked{" "}
										<time
											dateTime={request.createdAt}
											title={absoluteTime(request.createdAt)}
										>
											{relativeTime(request.createdAt)}
										</time>
									</Text>
								</span>
								<CaretRight
									size={14}
									aria-hidden
									className="shrink-0 self-center text-kumo-subtle"
								/>
							</Link>
						</li>
					);
				})}
			</Collection>
		</section>
	);
}
