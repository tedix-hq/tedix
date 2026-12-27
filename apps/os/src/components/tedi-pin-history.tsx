import { ClockCounterClockwise } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { TediControlPlaneBindingHistory } from "@tedix/api-contract/schemas/control-plane";
import type { ReactNode } from "react";
import { LoadError } from "@/components/kumo/alert";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { useOsFormattingPreferences } from "@/lib/format";
import { tediPinHistoryQueryOptions } from "@/lib/query-options/tedis";
import { absoluteTime, relativeTime } from "@/lib/time";

const KIND_LABELS: Record<TediControlPlaneBindingHistory["kind"], string> = {
	runtime_profile: "Settings",
	policy_pack: "Rules",
	workspace_template_set: "Workspace templates",
};

/** One plain sentence for a pin change. */
export function describePinChange(entry: TediControlPlaneBindingHistory) {
	const label = KIND_LABELS[entry.kind];
	return entry.previousRevisionId ? `${label} updated` : `${label} chosen`;
}

/**
 * The tedi's control-plane pin history: each time an agent settings profile, policy
 * pack, or workspace template set was pinned to a new revision, newest first.
 */
export function TediPinHistory({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();
	const history = useQuery(tediPinHistoryQueryOptions(tediId));

	let body: ReactNode;
	if (history.isPending) {
		body = (
			<div role="status" aria-label="Loading settings history">
				<ListSkeleton rows={2} />
			</div>
		);
	} else if (history.isError) {
		body = (
			<LoadError
				title="Settings history could not be loaded"
				error={history.error}
				retryLabel="Try again"
				onRetry={() => void history.refetch()}
				retrying={history.isFetching}
			/>
		);
	} else if (history.data.data.length === 0) {
		body = (
			<Empty appearance="quiet">
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<ClockCounterClockwise size={20} />
					</EmptyMedia>
					<EmptyTitle>No settings changes yet</EmptyTitle>
					<EmptyDescription>
						Nobody has chosen settings, rules or workspace templates for this
						tedi yet.
					</EmptyDescription>
				</EmptyHeader>
			</Empty>
		);
	} else {
		body = (
			<ul className="m-0 grid list-none gap-1.5 p-0">
				{history.data.data.map((entry) => (
					<Surface
						key={entry.id}
						data-pin-kind={entry.kind}
						className="grid min-w-0 gap-0.5 px-3 py-2"
						render={<li />}
					>
						<Text as="span" role="body" tone="strong" weight="medium">
							{describePinChange(entry)}
							{entry.changeReason ? ` — ${entry.changeReason}` : ""}
						</Text>
						<Text as="span" role="label" tone="secondary">
							<time
								dateTime={entry.effectiveAt}
								title={absoluteTime(entry.effectiveAt)}
							>
								{relativeTime(entry.effectiveAt)}
							</time>
						</Text>
					</Surface>
				))}
			</ul>
		);
	}

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Settings history</SectionTitle>
					<SectionDescription>
						When this tedi's settings, rules and workspace templates were chosen
						or updated.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{body}
		</PageSection>
	);
}
