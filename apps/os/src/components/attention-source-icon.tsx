import {
	CloudIcon,
	DesktopIcon,
	FactoryIcon,
	TimerIcon,
	QuestionIcon,
} from "@phosphor-icons/react";
import { ATTENTION_SOURCES } from "@/lib/attention";

export function AttentionSourceIcon({
	source,
}: {
	source: keyof typeof ATTENTION_SOURCES;
}) {
	const Icon = source.startsWith("local_")
		? DesktopIcon
		: source === "cloud_tedi"
			? CloudIcon
			: source === "factory"
				? FactoryIcon
				: source === "coordinator"
					? TimerIcon
					: QuestionIcon;
	return (
		<Icon
			size={16}
			aria-hidden
			style={{ color: ATTENTION_SOURCES[source].color }}
		/>
	);
}
