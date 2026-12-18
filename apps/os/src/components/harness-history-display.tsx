import { ClockCounterClockwise } from "@phosphor-icons/react";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { absoluteTime, relativeTime } from "@/lib/time";

/** Newest first, regardless of the order the API returned. */
export function newestFirst<T extends { createdAt: string }>(
	rows: readonly T[],
): T[] {
	return [...rows].sort(
		(a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
	);
}

export function Created({ at }: { at: string }) {
	return (
		<time dateTime={at} title={absoluteTime(at)}>
			{relativeTime(at)}
		</time>
	);
}

export function shortValue(value: string | null): string {
	if (value === null) return "none";
	return value.length > 16 ? `${value.slice(0, 16)}…` : value;
}

export function HistoryEmpty({
	title,
	description,
}: {
	title: string;
	description: string;
}) {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<ClockCounterClockwise size={20} />
				</EmptyMedia>
				<EmptyTitle>{title}</EmptyTitle>
				<EmptyDescription>{description}</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}
