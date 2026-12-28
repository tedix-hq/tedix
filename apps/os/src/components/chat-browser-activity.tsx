import { useState } from "react";
import type { BrowserEntry } from "@/lib/browser-activity";
import { shortDeadline } from "@/lib/time";
import { ChatDetailsSection } from "./chat-details";
import { Button } from "./kumo/button";
import { Text } from "./kumo/text";

export function ChatBrowserActivity({
	entries,
}: {
	entries: readonly BrowserEntry[];
}) {
	const [expanded, setExpanded] = useState(false);
	if (!entries.length) return null;
	const latest = [...entries]
		.reverse()
		.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
	return (
		<ChatDetailsSection title="Browser activity" empty="">
			<ol className="m-0 grid min-w-0 list-none divide-y divide-kumo-line p-0">
				{(expanded ? latest : latest.slice(0, 5)).map((row) => (
					<li key={row.key} className="grid min-w-0 gap-0.5 py-2">
						<Text role="control" className="wrap-anywhere">
							{row.action}
							{row.site && (
								<Text as="span" role="label" tone="secondary">
									{" "}
									· {row.site}
								</Text>
							)}
						</Text>
						<Text role="caption" tone="secondary">
							{row.control} · {row.browser} ·{" "}
							<time dateTime={row.at}>{shortDeadline(row.at)}</time>
						</Text>
					</li>
				))}
			</ol>
			{entries.length > 5 && (
				<Button
					variant="ghost"
					size="sm"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					{expanded ? "Show less" : "Show all " + entries.length + " actions"}
				</Button>
			)}
		</ChatDetailsSection>
	);
}
