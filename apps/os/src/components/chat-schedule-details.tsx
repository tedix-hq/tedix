import type { OsChatSchedule } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";

export const chatScheduleAudience =
	"People with Build access to this workspace, and admins with an approved inspection.";

export function ChatScheduleDetails({
	details,
	href,
}: {
	details: OsChatSchedule["chatDetails"];
	href?: string;
}) {
	const destination = details?.conversationTitle?.trim() || "Chat name unknown";
	return (
		<div className="min-w-0 max-w-prose break-words whitespace-normal">
			<Text as="p" role="caption" tone="secondary">
				Set up by: {details?.createdBy || "Unknown"}
			</Text>
			<Text as="p" role="caption" tone="secondary">
				Posts to:{" "}
				{href ? (
					<Link href={href} variant="prose">
						{destination}
					</Link>
				) : (
					destination
				)}
			</Text>
			<Text as="p" role="caption" tone="secondary">
				Who can read results: {chatScheduleAudience}
			</Text>
		</div>
	);
}

export function ChatScheduleReplacementGuide() {
	return (
		<Text as="p" role="caption" tone="secondary">
			To post to a different chat, pause this automation first and let any run
			in progress finish. In the destination chat, go to Chat details →
			Automations → New automation. Check who can read results before entering
			instructions you want to share there. Previous results stay in the
			original chat. Naming someone in the instructions does not give them
			access.
		</Text>
	);
}
