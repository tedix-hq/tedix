import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	docsSiteWorkspaceQueryOptions,
	siteRecoveryManifestQueryOptions,
	sitesQueryOptions,
} from "@/lib/query-options/sites";

function needsGitHubReconnect(error: unknown) {
	return errorMessage(error).startsWith("Reconnect GitHub");
}

export function useSiteDocsWorkspace(siteId: string, enabled: boolean) {
	const queryClient = useQueryClient();
	const [publishingBuildId, setPublishingBuildId] = useState<string>();
	const docs = useQuery({
		...docsSiteWorkspaceQueryOptions(siteId),
		enabled,
		refetchInterval: (query) =>
			publishingBuildId ||
			query.state.data?.changes.some((change) => change.status === "validating")
				? 2_000
				: false,
	});
	const firstPublication =
		docs.data?.site.sourceProvider === "github" &&
		docs.data.site.sourceAuthMode === "connection" &&
		!docs.data.site.activeBuildId;
	const publishingBuild = docs.data?.builds.find(
		(build) => build.id === publishingBuildId,
	);
	const published =
		!!publishingBuildId && docs.data?.site.activeBuildId === publishingBuildId;
	useEffect(() => {
		if (published || publishingBuild?.status === "failed") {
			setPublishingBuildId(undefined);
			void queryClient.invalidateQueries(sitesQueryOptions());
			void queryClient.invalidateQueries(
				siteRecoveryManifestQueryOptions(siteId),
			);
			if (published) toast.success("Documentation published");
			else
				toast.error(
					errorMessage(
						publishingBuild?.error,
						"The documentation build failed.",
					),
				);
		}
	}, [published, publishingBuild, queryClient, siteId]);
	const buildPreview = useMutation({
		mutationFn: () =>
			firstPublication
				? osApi.docs.buildAndPublish({ siteId })
				: osApi.docs.startBuild({ siteId }),
		onSuccess: (result) => {
			void queryClient.invalidateQueries(docsSiteWorkspaceQueryOptions(siteId));
			if (firstPublication) setPublishingBuildId(result.build.id);
			else toast.success("Preview build started");
		},
		onError: (error) => {
			if (!needsGitHubReconnect(error))
				toast.error(
					errorMessage(error, "Could not start the documentation build."),
				);
		},
	});
	const publish = useMutation({
		mutationFn: (input: { buildId: string; rollback: boolean }) =>
			input.rollback
				? osApi.docs.rollbackBuild({ siteId, buildId: input.buildId })
				: osApi.docs.publishBuild({ siteId, buildId: input.buildId }),
		onSuccess: () => {
			void queryClient.invalidateQueries(docsSiteWorkspaceQueryOptions(siteId));
			void queryClient.invalidateQueries(
				siteRecoveryManifestQueryOptions(siteId),
			);
			void queryClient.invalidateQueries(sitesQueryOptions());
			toast.success("Live version updated");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not make this version live.")),
	});
	return {
		docs,
		firstPublication,
		isPublishingBuild: !!publishingBuildId,
		buildPreview,
		publish,
		showGitHubReconnect: needsGitHubReconnect(buildPreview.error),
	};
}
