import { useQuery } from "@tanstack/react-query";
import { lazy } from "react";
import { FileOutputView } from "@/components/file-output-view";
import { LoadError } from "@/components/kumo/alert";
import { LoadingArea } from "@/components/loading-area";
import { outputDetailQueryOptions } from "@/lib/query-options/workspaces";

const SavedOutputContentView = lazy(() =>
	import("@/components/saved-output-content").then((module) => ({
		default: module.SavedOutputContentView,
	})),
);

/** A saved file by its Output, read-only. A PDF can open at a page. */
export function SavedFileView({
	outputId,
	page,
}: {
	outputId: string;
	page?: number;
}) {
	const detail = useQuery(outputDetailQueryOptions(outputId));
	if (detail.isPending)
		return <LoadingArea className="h-60" label="Loading file" />;
	if (detail.isError)
		return (
			<LoadError
				title="This file could not be loaded"
				help="It may be unavailable or you may no longer have access."
				error={detail.error}
				onRetry={() => void detail.refetch()}
				retrying={detail.isFetching}
			/>
		);
	const { content, outputId: id } = detail.data.currentRevision;
	return content.kind === "document" && content.file ? (
		<FileOutputView {...content.file} page={page} />
	) : (
		<SavedOutputContentView outputId={id} content={content} />
	);
}
