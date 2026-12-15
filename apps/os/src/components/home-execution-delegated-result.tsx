import type { HomeChildRunEvidence } from "@tedix/api-contract/schemas/kernel-child-runs";
import { ChatMarkdown } from "@/components/chat-markdown";
import { Disclosure } from "@/components/home-execution-evidence";
import { CodeBlock } from "@/components/kumo/code";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import { delegatedResult } from "@/lib/execution-detail-copy";
import { formatCount } from "@/lib/format";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

export function DelegatedResultView({
	evidence,
	tediName,
}: {
	evidence: Pick<HomeChildRunEvidence, "status" | "preview">;
	tediName: string;
}) {
	const result = delegatedResult(evidence.status, evidence.preview, tediName);
	if (result.kind === "working")
		return (
			<Text
				as="p"
				role="body"
				tone="secondary"
				className="flex items-center gap-2"
			>
				<Loader size={14} aria-hidden />
				{result.message}
			</Text>
		);
	if (result.kind === "empty")
		return (
			<Text role="body" tone="secondary">
				{result.message}
			</Text>
		);
	if (result.kind === "text") return <ChatMarkdown content={result.markdown} />;
	return (
		<div className="grid min-w-0 gap-3">
			<Text role="body" tone="secondary">
				{result.message}
				{result.truncatedChars != null
					? ` Only the first part of its ${formatCount(result.truncatedChars)} characters was kept.`
					: ""}
			</Text>
			<Disclosure label="Show raw">
				<CodeBlock
					lang="json"
					showCopyButton
					code={sanitizeUntrustedText(result.raw)}
					className="max-h-96 min-w-0 max-w-full overflow-auto [&_code]:!whitespace-pre-wrap [&_pre]:!whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere]"
				/>
			</Disclosure>
		</div>
	);
}
