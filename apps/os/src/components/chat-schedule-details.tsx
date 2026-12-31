import type { OsChatSchedule } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { useOsLocale } from "@/lib/use-os-locale";
import { germanCopy } from "@/shared/os-copy-de";

export function ChatScheduleAudience() {
	useOsLocale();
	return (
		<Text as="p" role="caption" tone="secondary">
			{germanCopy(
				"Who can read results: People with Build access to this workspace, and admins with an approved inspection.",
				"Ergebnisse sehen Personen mit Build-Zugriff auf diesen Arbeitsbereich sowie Admins mit genehmigter Einsicht.",
			)}
		</Text>
	);
}

export function ChatScheduleDetails({
	details,
	href,
}: {
	details: OsChatSchedule["chatDetails"];
	href?: string;
}) {
	useOsLocale();
	const destination =
		details?.conversationTitle?.trim() ||
		germanCopy("Chat name unknown", "Chatname unbekannt");
	return (
		<div className="min-w-0 max-w-prose break-words whitespace-normal">
			<Text as="p" role="caption" tone="secondary">
				{germanCopy("Set up by:", "Erstellt von:")}{" "}
				{details?.createdBy || germanCopy("Unknown", "Unbekannt")}
			</Text>
			<Text as="p" role="caption" tone="secondary">
				{germanCopy("Posts to:", "Zielchat:")}{" "}
				{href ? (
					<Link href={href} variant="prose">
						{destination}
					</Link>
				) : (
					destination
				)}
			</Text>
			<ChatScheduleAudience />
		</div>
	);
}

export function ChatScheduleReplacementGuide() {
	useOsLocale();
	return (
		<Text as="p" role="caption" tone="secondary">
			{germanCopy(
				"To switch chats, pause this automation and wait for any run to finish. In the new chat, check who has access, then choose Chat details → Automations → New automation. Previous results stay in the original chat. Mentions don’t grant access.",
				"Für einen Chatwechsel diese Automatisierung pausieren und laufende Aufträge abwarten. Im neuen Chat den Zugriff prüfen und unter Chatdetails → Automatisierungen eine neue Automatisierung anlegen. Bisherige Ergebnisse bleiben im alten Chat. Erwähnungen gewähren keinen Zugriff.",
			)}
		</Text>
	);
}
