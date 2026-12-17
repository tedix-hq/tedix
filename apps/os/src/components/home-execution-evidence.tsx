import { CheckCircle, Clock, Warning } from "@phosphor-icons/react";
import { useId } from "react";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";

const ROW_STATUS = {
	complete: { Icon: CheckCircle, color: "text-kumo-success", label: "Done" },
	pending: { Icon: Clock, color: "text-kumo-subtle", label: "Waiting" },
	warning: {
		Icon: Warning,
		color: "text-kumo-warning",
		label: "Needs attention",
	},
} as const;

export function EvidenceRow({
	title,
	detail,
	tone = "complete",
	children,
}: {
	title: string;
	detail?: string | null;
	tone?: keyof typeof ROW_STATUS;
	children?: React.ReactNode;
}) {
	const titleId = useId();
	const { Icon, color, label } = ROW_STATUS[tone];

	return (
		<li
			aria-labelledby={titleId}
			className="flex min-w-0 items-start gap-3 px-3 py-2"
		>
			<Icon
				aria-hidden="true"
				className={`mt-0.5 shrink-0 ${color}`}
				size={17}
			/>
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				<Text
					as="strong"
					id={titleId}
					role="body"
					weight="medium"
					className="[overflow-wrap:anywhere]"
				>
					{title}
					<span className="sr-only">{` ${label}`}</span>
				</Text>
				{detail ? (
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="[overflow-wrap:anywhere]"
					>
						{detail}
					</Text>
				) : null}
				{children}
			</span>
		</li>
	);
}

/** A long identifier: truncated to the row, copyable in full. */
export function CopyableId({ value }: { value: string }) {
	return (
		<ClipboardText
			size="sm"
			text={value}
			textToCopy={value}
			className="mt-1 max-w-full"
		/>
	);
}

export function Disclosure({
	label,
	defaultOpen,
	children,
}: {
	label: string;
	defaultOpen?: boolean;
	children: React.ReactNode;
}) {
	return (
		<Collapsible defaultOpen={defaultOpen}>
			<CollapsibleDefaultTrigger className="group/disclosure">
				{label}
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent className="min-w-0 pt-3">
				{children}
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
