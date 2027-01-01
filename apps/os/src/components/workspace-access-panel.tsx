import { LoadError } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { useWorkspaceAccess } from "@/hooks/use-workspace-access";
import { ConnectedData } from "./workspace-access-connected-data";
import { WorkspaceClientShare } from "./workspace-client-share";
import { germanCopy } from "@/shared/os-copy-de";
import { InviteSection } from "./workspace-access-invite-section";
import { LinkSection } from "./workspace-access-link-section";
import { PeopleSection } from "./workspace-access-people-section";
import type { WorkspaceAccessProps } from "./workspace-access-types";
import { RemovalConfirm } from "./workspace-share-rows";
import { errorText } from "./workspace-share-text";

export function WorkspaceAccess(props: WorkspaceAccessProps) {
	const {
		sharing,
		publicShares,
		pending,
		remove,
		setPending,
		inviteSection,
		peopleSection,
		linkSection,
	} = useWorkspaceAccess(props);

	return (
		<>
			<Text role="body" tone="secondary" className="m-0">
				{germanCopy(
					"Workspace access can include files and apps you add later. To share just one file, open it and use that file’s Share button.",
					"Zugriff auf den Arbeitsbereich gilt auch für später hinzugefügte Dateien und Apps. Um nur eine Datei zu teilen, öffne sie und nutze ihren Teilen-Knopf.",
				)}
			</Text>
			{linkSection.canManage ? (
				<WorkspaceClientShare
					key={props.workspaceId}
					workspaceId={props.workspaceId}
				/>
			) : null}
			{sharing.isError ? (
				<LoadError
					title="Can't load sharing"
					error={sharing.error}
					onRetry={() => {
						void sharing.refetch();
					}}
					retrying={sharing.isFetching}
				/>
			) : null}

			{sharing.isPending && (
				<LoadingArea className="h-16" label="Loading workspace access" />
			)}
			{sharing.data && (
				<>
					<PeopleSection {...peopleSection} />
					<ConnectedData sources={publicShares.data?.connectedData ?? []} />
					<InviteSection {...inviteSection} />
				</>
			)}

			{pending ? (
				<RemovalConfirm
					pending={pending}
					busy={remove.isPending}
					error={remove.isError ? errorText(remove.error, "") : null}
					onToggleKeep={(userId) =>
						setPending((current) => {
							if (!current) return current;
							const keep = new Set(current.keep);
							if (keep.has(userId)) keep.delete(userId);
							else keep.add(userId);
							return { ...current, keep };
						})
					}
					onCancel={() => setPending(null)}
					onConfirm={() => remove.mutate(pending)}
				/>
			) : null}

			<LinkSection {...linkSection} />
		</>
	);
}
