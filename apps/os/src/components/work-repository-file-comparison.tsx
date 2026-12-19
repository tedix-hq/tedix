import type { UseQueryResult } from "@tanstack/react-query";
import type { WorkRepositoryReviewResult } from "@tedix/api-contract/schemas/work-attempts";
import { ProposalDiff } from "@/components/canvas-proposal-diff";
import { LoadError } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";

function FileContent({ file }: { file: WorkRepositoryReviewResult["head"] }) {
	if (!file) return null;
	if (file.status !== "text")
		return (
			<Text role="label" tone="secondary">
				{file.status === "missing"
					? "File absent"
					: file.status === "binary"
						? "Binary file"
						: "File exceeds the 256 KiB preview limit"}
				{file.bytes !== null ? ` · ${file.bytes} bytes` : ""}
			</Text>
		);
	return (
		<pre className="m-0 max-h-96 overflow-auto whitespace-pre type-tedix-caption">
			<code>{file.text}</code>
		</pre>
	);
}

export function WorkRepositoryFileComparison({
	file,
	comparison,
}: {
	file: string;
	comparison: UseQueryResult<WorkRepositoryReviewResult>;
}) {
	const { base, head } = comparison.data ?? {};
	return (
		<section aria-label={`Compare ${file}`} className="grid min-w-0 gap-2">
			<Text weight="medium">{file}</Text>
			{comparison.isPending ? (
				<LoadingArea className="h-20" label="Loading comparison" />
			) : comparison.isError ? (
				<LoadError
					title="File comparison unavailable"
					error={comparison.error}
					onRetry={() => comparison.refetch()}
					retrying={comparison.isFetching}
				/>
			) : comparison.data ? (
				<>
					<Text role="label" tone="secondary">
						{base?.status === "text" &&
						head?.status === "text" &&
						base.text === head.text
							? "File unchanged"
							: "Base and recorded result"}
					</Text>
					{base &&
					head &&
					["text", "missing"].includes(base.status) &&
					["text", "missing"].includes(head.status) ? (
						<ProposalDiff
							baseText={base.text ?? ""}
							previewTextValue={head.text ?? ""}
							baseMoved={false}
						/>
					) : null}
					<div className="grid min-w-0 gap-4 lg:grid-cols-2">
						<div className="min-w-0">
							<Text as="h3" role="label">
								Base
							</Text>
							<FileContent file={comparison.data.base} />
						</div>
						<div className="min-w-0">
							<Text as="h3" role="label">
								Result
							</Text>
							<FileContent file={comparison.data.head} />
						</div>
					</div>
				</>
			) : null}
		</section>
	);
}
