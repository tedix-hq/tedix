import { useQuery } from "@tanstack/react-query";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { useMemo, type ReactNode } from "react";
import { AppLoading } from "@/components/app-loading";
import { useShareCopy } from "@/components/guest-app-copy";
import { AppRuntimeDraftProvider } from "@/components/app-runtime-draft-store";
import { AppRuntimeSandbox } from "@/components/app-runtime-sandbox";
import type { SharedFile } from "@/components/use-app-runtime-host";
import { osQuery } from "@/lib/os-query-options";

/**
 * The file's own editor for a colleague who was given this one file to comment
 * on or edit. Every read and save is checked against their name on the link.
 */
export function SharedFileEditor({
	outputId,
	title,
	fallback,
}: {
	outputId: string;
	title: string;
	/** The saved version, shown when the editor cannot open. */
	fallback: ReactNode;
}) {
	const { locale, t } = useShareCopy();
	const opened = useQuery(
		osQuery.osShares.shares.openFile.queryOptions({
			input: { outputId },
			staleTime: Number.POSITIVE_INFINITY,
			gcTime: 0,
			// The page mounts this again when their role changes. The earlier
			// answer would keep someone who may now edit unable to type.
			refetchOnMount: "always",
		}),
	);
	const data = opened.isFetchedAfterMount ? opened.data : undefined;
	const sharedFile = useMemo<SharedFile | null>(
		() =>
			data
				? {
						role: data.fileRole === "edit" ? "build" : "use",
						resource: fileRow(outputId, title, data.workspaceId, data.slot),
					}
				: null,
		[data, outputId, title],
	);
	if (opened.isError) return fallback;
	if (!data || !sharedFile)
		return <AppLoading label={t("share_opening_editor")} />;
	return (
		<div className="flex min-h-[70dvh] min-w-0 flex-1 flex-col lg:min-h-0">
			<AppRuntimeDraftProvider scope={outputId}>
				<AppRuntimeSandbox
					workspaceId={data.workspaceId}
					gadget={{ id: outputId, name: title }}
					manifest={data.manifest}
					revision={1}
					files={data.files}
					passage={
						new URLSearchParams(window.location.search).get("passage") ??
						undefined
					}
					sharedFile={sharedFile}
					visitorLocale={locale}
				/>
			</AppRuntimeDraftProvider>
		</div>
	);
}

/** The editor finds its file through a workspace row; here it is the only one. */
function fileRow(
	outputId: string,
	name: string,
	workspaceId: string,
	slot: string,
): OsWorkspaceResource {
	return {
		id: outputId,
		organizationId: "",
		workspaceId,
		slot,
		providerId: "tedix",
		connectionScope: "tenant",
		personalOwnerUserId: null,
		connectionInstanceId: null,
		providerAccess: null,
		requiredScopes: [],
		resourceType: "output",
		providerResourceId: outputId,
		name: name || "File",
		metadata: {},
		status: "active",
		createdByKind: "user",
		createdById: "",
		createdAt: "",
		updatedAt: "",
		removedAt: null,
	};
}
