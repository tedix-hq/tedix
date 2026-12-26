import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osQuery } from "@/lib/os-query-options";

type Part = "raw" | "html";

function OriginalSource({
	tediId,
	messageId,
	part,
}: {
	tediId: string;
	messageId: string;
	part: Part;
}) {
	const source = useQuery(
		osQuery.tediEmail.getMessageSource.queryOptions({
			input: { tediId, messageId, part },
		}),
	);
	if (source.isPending) return <ListSkeleton rows={2} rowClassName="h-16" />;
	if (source.isError) {
		return (
			<LoadError
				title="Could not load the original"
				error={source.error}
				onRetry={() => void source.refetch()}
				retrying={source.isFetching}
				className="[overflow-wrap:anywhere]"
			/>
		);
	}
	return (
		<div className="space-y-1">
			{source.data.content ? (
				<pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-kumo-hairline p-2 font-mono type-tedix-caption">
					{source.data.content}
				</pre>
			) : (
				<Text tone="secondary">
					{part === "html"
						? "This message has no HTML body."
						: "The original source is not stored for this message."}
				</Text>
			)}
			{source.data.truncated && (
				<Text role="caption" tone="secondary">
					Showing the first part only; the source is longer.
				</Text>
			)}
		</div>
	);
}

export function ViewOriginal({
	tediId,
	messageId,
}: {
	tediId: string;
	messageId: string;
}) {
	const [open, setOpen] = useState(false);
	const [part, setPart] = useState<Part>("raw");
	return (
		<div className="space-y-2">
			<Button
				variant="ghost"
				size="sm"
				aria-expanded={open}
				onClick={() => setOpen((value) => !value)}
			>
				{open ? "Hide original" : "View original"}
			</Button>
			{open && (
				<>
					<SegmentedControl
						value={part}
						onValueChange={(value) => setPart(value as Part)}
						options={[
							{ value: "raw", label: "Raw source" },
							{ value: "html", label: "HTML body" },
						]}
						ariaLabel="Original format"
						compact
					/>
					<OriginalSource tediId={tediId} messageId={messageId} part={part} />
				</>
			)}
		</div>
	);
}
