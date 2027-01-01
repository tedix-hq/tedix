import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { EmailFilingView } from "@tedix/api-contract/schemas/tedi-email-filing";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type Filing = EmailFilingView["filings"][number];
type Place = {
	workspaceId: string;
	folderPath: string | null;
	fileName: string;
};

function placeLabel(filing: Filing) {
	return filing.folderPath
		? `${filing.workspaceName} › ${filing.folderPath.replaceAll("/", " › ")}`
		: filing.workspaceName;
}

/** Where a thread's attachments belong. Nothing is filed until a person says so. */
export function AttachmentFiling({
	tediId,
	threadId,
}: {
	tediId: string;
	threadId: string;
}) {
	const queryClient = useQueryClient();
	const context = useOsOperationalContext();
	const canFile =
		context.data?.authority.permissions.includes("os:author") ?? false;
	const options = osQuery.tediEmail.proposeFiling.queryOptions({
		input: { tediId, threadId },
	});
	const view = useQuery(options);
	const file = useMutation({
		...osQuery.tediEmail.fileAttachments.mutationOptions(),
		onSuccess: (next) => queryClient.setQueryData(options.queryKey, next),
		onError: (error) =>
			toast.error(errorMessage(error, "Could not file the attachment")),
	});
	const automatic = useMutation({
		...osQuery.tediEmail.setFilingAutomatic.mutationOptions(),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tediEmail() }),
		onError: (error) =>
			toast.error(errorMessage(error, "Could not change automatic filing")),
	});

	if (view.isPending) return <ListSkeleton rows={1} rowClassName="h-20" />;
	if (view.isError)
		return (
			<LoadError
				title="Could not suggest where the attachments belong"
				error={view.error}
				onRetry={() => void view.refetch()}
				retrying={view.isFetching}
				className="[overflow-wrap:anywhere]"
			/>
		);
	const { filings, workspaces, senders } = view.data;
	if (filings.length === 0) return null;
	const open = filings.filter((filing) => !filing.outputId);
	const send = (items: (Place & { attachmentId: string })[]) =>
		file.mutate({ tediId, threadId, items });

	return (
		<Surface className="space-y-3 p-3" data-testid="attachment-filing">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<Text role="label">File the attachments</Text>
				{canFile && open.length > 1 && (
					<Button
						size="sm"
						disabled={file.isPending}
						onClick={() =>
							send(
								open.map((filing) => ({
									attachmentId: filing.attachmentId,
									workspaceId: filing.workspaceId,
									folderPath: filing.folderPath,
									fileName: filing.fileName,
								})),
							)
						}
					>
						Accept all {open.length}
					</Button>
				)}
			</div>
			<ul className="space-y-3" aria-label="Filing suggestions">
				{filings.map((filing) => (
					<FilingRow
						key={filing.attachmentId}
						filing={filing}
						workspaces={workspaces}
						canFile={canFile}
						busy={file.isPending}
						onFile={(place) =>
							send([{ attachmentId: filing.attachmentId, ...place }])
						}
					/>
				))}
			</ul>
			{canFile &&
				senders
					.filter((item) => item.canBeAutomatic || item.automatic)
					.map((item) => (
						<div key={item.sender} className="flex items-start gap-3">
							<Switch
								id={`file-automatically-${item.sender}`}
								checked={item.automatic}
								disabled={automatic.isPending}
								aria-label={`File mail from ${item.sender} without asking`}
								onCheckedChange={(checked) =>
									automatic.mutate({
										tediId,
										sender: item.sender,
										automatic: checked,
									})
								}
							/>
							<div className="min-w-0 space-y-0.5">
								<Text role="body" className="break-words">
									File mail from {item.sender} without asking
								</Text>
								<Text role="caption" tone="secondary">
									Only mail that proves it came from their domain. Other mail
									still asks.
								</Text>
							</div>
						</div>
					))}
		</Surface>
	);
}

function FilingRow({
	filing,
	workspaces,
	canFile,
	busy,
	onFile,
}: {
	filing: Filing;
	workspaces: EmailFilingView["workspaces"];
	canFile: boolean;
	busy: boolean;
	onFile: (place: Place) => void;
}) {
	const [changing, setChanging] = useState(false);
	const filed = Boolean(filing.outputId);
	return (
		<li className="space-y-1 border-t border-kumo-line pt-2">
			<Text role="caption" tone="secondary" className="break-all">
				{filing.originalName}
			</Text>
			<Text role="body" weight="semibold" className="break-words">
				{filing.fileName}
			</Text>
			<Text role="body" className="break-words">
				{filed ? "Filed in " : "Goes to "}
				{placeLabel(filing)}
			</Text>
			{filing.outputId ? (
				<Link href={`/outputs/${filing.outputId}`}>Open file</Link>
			) : (
				<Text role="caption" tone="secondary" className="break-words">
					{filing.reason}
				</Text>
			)}
			{!filed && canFile && !changing && (
				<div className="flex flex-wrap gap-2 pt-1">
					<Button
						size="sm"
						variant="secondary"
						disabled={busy}
						aria-label={`Accept ${filing.originalName}`}
						onClick={() =>
							onFile({
								workspaceId: filing.workspaceId,
								folderPath: filing.folderPath,
								fileName: filing.fileName,
							})
						}
					>
						Accept
					</Button>
					<Button
						size="sm"
						variant="ghost"
						disabled={busy}
						aria-label={`Change ${filing.originalName}`}
						onClick={() => setChanging(true)}
					>
						Change
					</Button>
				</div>
			)}
			{!filed && changing && (
				<ChangePlace
					filing={filing}
					workspaces={workspaces}
					busy={busy}
					onCancel={() => setChanging(false)}
					onFile={onFile}
				/>
			)}
		</li>
	);
}

function ChangePlace({
	filing,
	workspaces,
	busy,
	onCancel,
	onFile,
}: {
	filing: Filing;
	workspaces: EmailFilingView["workspaces"];
	busy: boolean;
	onCancel: () => void;
	onFile: (place: Place) => void;
}) {
	const [workspaceId, setWorkspaceId] = useState(filing.workspaceId);
	const [folder, setFolder] = useState(filing.folderPath ?? "");
	const [fileName, setFileName] = useState(filing.fileName);
	const id = filing.attachmentId;
	const folders =
		workspaces.find((item) => item.id === workspaceId)?.folders ?? [];
	return (
		<form
			className="grid gap-3 pt-1 sm:grid-cols-3"
			onSubmit={(event) => {
				event.preventDefault();
				const path = folder
					.split("/")
					.map((part) => part.trim())
					.filter(Boolean)
					.join("/");
				onFile({
					workspaceId,
					folderPath: path || null,
					fileName: fileName.trim(),
				});
			}}
		>
			<div className="space-y-1">
				<Label htmlFor={`filing-workspace-${id}`}>Workspace</Label>
				<Select
					value={workspaceId}
					items={Object.fromEntries(
						workspaces.map((item) => [item.id, item.name]),
					)}
					onValueChange={(value) => setWorkspaceId(String(value))}
				>
					<SelectTrigger
						id={`filing-workspace-${id}`}
						className="w-full"
						aria-label="Workspace"
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{workspaces.map((item) => (
							<SelectItem key={item.id} value={item.id}>
								{item.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
			<div className="space-y-1">
				<Label htmlFor={`filing-folder-${id}`}>Folder</Label>
				<Input
					id={`filing-folder-${id}`}
					aria-label="Folder"
					list={`filing-folders-${id}`}
					value={folder}
					onChange={(event) => setFolder(event.target.value)}
				/>
				<datalist id={`filing-folders-${id}`}>
					{folders.map((path) => (
						<option key={path} value={path} />
					))}
				</datalist>
			</div>
			<div className="space-y-1">
				<Label htmlFor={`filing-name-${id}`}>File name</Label>
				<Input
					id={`filing-name-${id}`}
					aria-label="File name"
					required
					value={fileName}
					onChange={(event) => setFileName(event.target.value)}
				/>
			</div>
			<div className="flex flex-wrap gap-2 sm:col-span-3">
				<Button size="sm" type="submit" disabled={busy || !fileName.trim()}>
					File here
				</Button>
				<Button size="sm" variant="ghost" type="button" onClick={onCancel}>
					Cancel
				</Button>
			</div>
		</form>
	);
}
