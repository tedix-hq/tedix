import {
	type OwnKeyFallback,
	OwnKeyFallbackSchema,
	ownKeyFallbackText,
} from "@tedix/api-contract/schemas/model-fallback";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { settingsPagePath } from "@/lib/os-settings-pages";

/** The move recorded with a Home reply, or null. */
export function ownKeyFallbackOfMessage(value: unknown): OwnKeyFallback | null {
	return OwnKeyFallbackSchema.safeParse(value).data ?? null;
}

/** Under a reply that Tedix credits paid because the organization's own key failed. */
export function OwnKeyFallbackNotice({
	fallback,
}: {
	fallback: OwnKeyFallback;
}) {
	return (
		<Text role="caption" tone="secondary" className="[overflow-wrap:anywhere]">
			{ownKeyFallbackText(fallback)}{" "}
			<Link href={settingsPagePath("models")}>Open Providers</Link>
		</Text>
	);
}
