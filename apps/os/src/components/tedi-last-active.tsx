import type { TediType } from "@tedix/api-contract/schemas/tedi";
import { absoluteTime, relativeTime } from "@/lib/time";

export function TediLastActive({ tedi }: { tedi: TediType }) {
	const seenAt = tedi.lastActivityAt ?? tedi.lastSeenAt;
	if (!seenAt) return <>No activity yet</>;
	return (
		<>
			Active{" "}
			<time dateTime={seenAt} title={absoluteTime(seenAt)}>
				{relativeTime(seenAt)}
			</time>
		</>
	);
}
