import {
	CheckCircle,
	Info,
	Warning,
	WarningCircle,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { Banner, BannerAction } from "@/components/kumo/banner";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import {
	type RunnersNow,
	type RunnersNowAction,
	summarizeRunnersNow,
} from "@/lib/runners-now";
import { absoluteTime, relativeTime } from "@/lib/time";
import { workRefreshOptions } from "@/lib/work-refresh";

const VIEW_COMPUTERS: RunnersNowAction = {
	label: "View computers",
	href: "/computers",
};

function StatusIcon({ summary }: { summary: RunnersNow }) {
	if (summary.variant === "error")
		return <WarningCircle aria-hidden size={18} weight="fill" />;
	if (summary.variant === "alert")
		return <Warning aria-hidden size={18} weight="fill" />;
	return summary.state === "taking" ? (
		<CheckCircle aria-hidden size={18} weight="fill" />
	) : (
		<Info aria-hidden size={18} weight="fill" />
	);
}

export function RunnersNowBanner({
	summary,
	now,
	quietAction = VIEW_COMPUTERS,
	children,
}: {
	summary: RunnersNow;
	now: number;
	quietAction?: RunnersNowAction;
	children?: ReactNode;
}) {
	const action = summary.action ?? quietAction;
	const seen = summary.lastPickedUpAt ?? summary.lastReportedAt;
	return (
		<section
			aria-label="Agent status"
			data-runners-now={summary.state}
			data-runner-problem={summary.leadProblemId ?? undefined}
			className="grid min-w-0 gap-1.5"
		>
			<Banner
				variant={summary.variant}
				icon={<StatusIcon summary={summary} />}
				title={summary.title}
				description={summary.description}
				action={
					<BannerAction
						href={action.href}
						variant={summary.action ? "primary" : "secondary"}
					>
						{action.label}
					</BannerAction>
				}
			/>
			{summary.counts.length > 0 || seen ? (
				<Text as="p" role="caption" tone="secondary" className="min-w-0">
					{summary.counts.join(" · ")}
					{seen ? (
						<>
							{summary.counts.length > 0 ? " · " : ""}
							{summary.lastPickedUpAt ? "last task picked up " : "last report "}
							<time dateTime={seen} title={absoluteTime(seen)}>
								{relativeTime(seen, new Date(now))}
							</time>
						</>
					) : null}
				</Text>
			) : null}
			{children}
		</section>
	);
}

export function RunnersNowUnavailable({
	retrying,
	onRetry,
}: {
	retrying: boolean;
	onRetry: () => void;
}) {
	return (
		<section aria-label="Agent status" data-runners-now="unavailable">
			<Banner
				variant="alert"
				icon={<Warning aria-hidden size={18} weight="fill" />}
				title="Agent status is unavailable"
				description="Reports from your computers could not be loaded. Try again to see whether agents are picking up Work."
				action={
					<BannerAction loading={retrying} onClick={onRetry}>
						Try again
					</BannerAction>
				}
			/>
		</section>
	);
}

export function RunnersNowBlock() {
	const health = useQuery({
		...dispatcherHealthQueryOptions(),
		...workRefreshOptions,
		refetchInterval: 30_000,
	});
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 15_000);
		return () => clearInterval(timer);
	}, []);

	if (health.isError) {
		return (
			<RunnersNowUnavailable
				retrying={health.isFetching}
				onRetry={() => void health.refetch()}
			/>
		);
	}
	if (health.data) {
		return (
			<RunnersNowBanner
				summary={summarizeRunnersNow(health.data.data, now)}
				now={now}
			/>
		);
	}
	return (
		<Skeleton
			className="h-16"
			role="status"
			aria-busy="true"
			aria-label="Loading agent status"
		/>
	);
}
