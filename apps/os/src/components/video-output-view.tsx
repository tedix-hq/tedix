import { useShareCopy } from "@/components/guest-app-copy";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { Text } from "@/components/kumo/text";

export function VideoOutputView({
	content,
}: {
	content: Extract<OsOutputContent, { kind: "video" }>;
}) {
	const { t } = useShareCopy();
	return (
		<figure className="mx-auto grid w-full max-w-5xl gap-3">
			<video
				className="aspect-video w-full rounded-xl border border-kumo-line bg-black shadow-sm"
				controls
				preload="metadata"
				src={`/api/video-renders/${encodeURIComponent(content.renderId)}/media`}
			>
				<track kind="captions" />
				{t("share_video_unsupported")}
			</video>
			{content.caption ? (
				<Text as="figcaption" role="body" tone="secondary">
					{content.caption}
				</Text>
			) : null}
		</figure>
	);
}
