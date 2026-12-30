import { Text } from "@/components/kumo/text";
import { formatDateTime } from "@/lib/time";

export function ScheduleStopDate({
	at,
	timeZone,
}: {
	at: string;
	timeZone?: string;
}) {
	return (
		<Text as="p" tone="secondary">
			{Date.parse(at) <= Date.now() ? "Stopped on " : "Stops on "}
			<time dateTime={at}>
				{formatDateTime(at, {
					day: "numeric",
					month: "long",
					...(timeZone ? { timeZone } : {}),
				})}
			</time>
		</Text>
	);
}
