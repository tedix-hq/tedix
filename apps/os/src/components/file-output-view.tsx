import "./output-views.css";
import { lazy, Suspense } from "react";
import { LoadingArea } from "@/components/loading-area";

const FilePreview = lazy(() =>
	import("./workspace-file-preview").then((module) => ({
		default: module.WorkspaceFilePreview,
	})),
);
export function FileOutputView(props: {
	workspaceId: string;
	resourceId: string;
	embedded?: boolean;
	page?: number;
}) {
	return (
		<Suspense fallback={<LoadingArea label="Loading file" />}>
			<FilePreview {...props} />
		</Suspense>
	);
}
