import type { ComponentProps, ReactNode } from "react";
import { Text } from "@/components/kumo/text";
import { useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";

export function RelativeTime({ at, now }: { at: string; now?: Date }) {
	useOsFormattingPreferences();
	return (
		<time dateTime={at} title={absoluteTime(at)}>
			{relativeTime(at, now)}
		</time>
	);
}

export function LedgerRow({
	badge,
	title,
	meta,
	hint,
	actions,
	className,
	...liProps
}: Omit<ComponentProps<"li">, "title" | "children"> & {
	badge?: ReactNode;
	title: ReactNode;
	meta?: ReactNode;
	hint?: ReactNode;
	actions?: ReactNode;
}) {
	return (
		<li
			className={cn(
				"flex min-w-0 flex-wrap items-start gap-3 px-4 py-3 sm:flex-nowrap",
				className,
			)}
			{...liProps}
		>
			<div className="grid min-w-0 flex-1 gap-1">
				<Text
					as="p"
					role="body"
					className="m-0 flex min-w-0 flex-wrap items-center gap-2"
				>
					{badge}
					{title}
				</Text>
				{meta ? (
					<Text
						as="p"
						role="label"
						tone="secondary"
						className="m-0 line-clamp-2"
					>
						{meta}
					</Text>
				) : null}
				{hint ? (
					<Text
						as="p"
						role="label"
						tone="secondary"
						className="m-0 line-clamp-2"
					>
						{hint}
					</Text>
				) : null}
			</div>
			{actions ? <div className="shrink-0 flex gap-2">{actions}</div> : null}
		</li>
	);
}
