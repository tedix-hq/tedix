import {
	keepPreviousData,
	useInfiniteQuery,
	useQuery,
} from "@tanstack/react-query";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { useState } from "react";
import { LoadingArea } from "@/components/loading-area";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Empty } from "@/components/kumo/empty";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osQuery } from "@/lib/os-query-options";

const PDF = "application/pdf";
const DRIVE_FOLDER = "application/vnd.google-apps.folder";
const TEXT_LIKE = /^text\/|json$|xml$|javascript$|yaml$/;

type DriveFile = { id: string | null; name: string; mimeType: string | null };

/** A connected Drive file or folder that can be opened in this browser. */
export function isBrowsableDriveResource(resource: OsWorkspaceResource) {
	return (
		resource.providerId === "google-drive" &&
		resource.status === "active" &&
		(resource.resourceType === "file" || resource.resourceType === "folder")
	);
}

function decodeBase64Text(data: string, partial: boolean) {
	const binary = atob(data);
	const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
	if (bytes.includes(0)) return null;
	// A cut-off range may end inside a character; hold that tail back.
	return new TextDecoder("utf-8").decode(bytes, { stream: partial });
}

function PdfNeedsOwnResource() {
	return (
		<Text as="p" role="body" tone="secondary">
			A PDF inside a folder cannot be previewed here. Attach the PDF itself to
			read its pages.
		</Text>
	);
}

function DrivePdfPreview({
	workspaceId,
	resourceId,
}: {
	workspaceId: string;
	resourceId: string;
}) {
	const [page, setPage] = useState(1);
	const query = useQuery({
		...osQuery.osWorkspaces.resources.readPdf.queryOptions({
			input: { workspaceId, resourceId, pageStart: page, pageLimit: 1 },
		}),
		placeholderData: keepPreviousData,
	});
	const switching = query.isPlaceholderData;
	if (query.isPending)
		return <LoadingArea className="h-40" label="Reading PDF" />;
	if (query.isError)
		return (
			<LoadError
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
				title="The PDF could not be read"
			/>
		);
	const { pdf } = query.data;
	const current = pdf.pages[0];
	return (
		<div
			className="grid gap-2"
			data-drive-pdf-preview
			aria-busy={switching || undefined}
		>
			<div className="flex items-center justify-between gap-2">
				<Text as="p" role="label" tone="secondary" className="m-0">
					Page {page} of {pdf.totalPages}
				</Text>
				<div className="flex gap-1.5">
					<Button
						size="sm"
						variant="outline"
						disabled={page <= 1}
						onClick={() => !switching && setPage(page - 1)}
					>
						Previous page
					</Button>
					<Button
						size="sm"
						variant="outline"
						disabled={!pdf.hasMorePages}
						onClick={() => !switching && setPage(page + 1)}
					>
						Next page
					</Button>
				</div>
			</div>
			{current?.text.trim() ? (
				<Surface
					render={<pre tabIndex={0} />}
					className={`m-0 max-h-[50vh] overflow-auto whitespace-pre-wrap wrap-anywhere p-3 type-tedix-body${switching ? " opacity-60" : ""}`}
				>
					{current.text}
				</Surface>
			) : (
				<Text as="p" role="body" tone="secondary">
					This page has no readable text.
				</Text>
			)}
			{current?.truncated ? (
				<Text as="p" role="caption" tone="secondary" className="m-0">
					Only the start of this page is shown.
				</Text>
			) : null}
		</div>
	);
}

function DriveFilePreview({
	workspaceId,
	resource,
	file,
}: {
	workspaceId: string;
	resource: OsWorkspaceResource;
	file: DriveFile;
}) {
	const inFolder = resource.resourceType === "folder";
	const knownPdf = file.mimeType === PDF;
	const query = useQuery({
		...osQuery.osWorkspaces.resources.readDriveFile.queryOptions({
			input: {
				workspaceId,
				resourceId: resource.id,
				...(file.id ? { fileId: file.id } : {}),
			},
		}),
		enabled: !knownPdf,
	});
	if (knownPdf)
		return inFolder ? (
			<PdfNeedsOwnResource />
		) : (
			<DrivePdfPreview workspaceId={workspaceId} resourceId={resource.id} />
		);
	if (query.isPending)
		return <LoadingArea className="h-40" label="Reading file" />;
	if (query.isError)
		return (
			<LoadError
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
				title="The file could not be read"
			/>
		);
	const { read } = query.data;
	if (read.file.mimeType === PDF || read.contentMimeType === PDF)
		return inFolder ? (
			<PdfNeedsOwnResource />
		) : (
			<DrivePdfPreview workspaceId={workspaceId} resourceId={resource.id} />
		);
	const text = TEXT_LIKE.test(read.contentMimeType)
		? decodeBase64Text(read.data, read.nextByteOffset !== null)
		: null;
	if (text === null)
		return (
			<Text as="p" role="body" tone="secondary">
				This kind of file ({read.contentMimeType}) cannot be previewed here.
			</Text>
		);
	return (
		<div className="grid gap-2" data-drive-text-preview>
			{text.trim() ? (
				<Surface
					render={<pre tabIndex={0} />}
					className="m-0 max-h-[50vh] overflow-auto whitespace-pre-wrap wrap-anywhere p-3 type-tedix-body"
				>
					{text}
				</Surface>
			) : (
				<Text as="p" role="body" tone="secondary">
					This file is empty.
				</Text>
			)}
			{read.nextByteOffset !== null ? (
				<Text as="p" role="caption" tone="secondary" className="m-0">
					Only the start of this file is shown.
				</Text>
			) : null}
		</div>
	);
}

function DriveFolderList({
	workspaceId,
	resource,
	selected,
	onSelect,
}: {
	workspaceId: string;
	resource: OsWorkspaceResource;
	selected: DriveFile | null;
	onSelect: (file: DriveFile) => void;
}) {
	const list = useInfiniteQuery(
		osQuery.osWorkspaces.resources.listDriveFiles.infiniteOptions({
			input: (pageToken: string | undefined) => ({
				workspaceId,
				resourceId: resource.id,
				limit: 25,
				...(pageToken ? { pageToken } : {}),
			}),
			initialPageParam: undefined as string | undefined,
			getNextPageParam: (page) => page.nextPageToken ?? undefined,
		}),
	);
	if (list.isPending)
		return <LoadingArea className="h-24" label="Loading files" />;
	if (list.isError)
		return (
			<LoadError
				error={list.error}
				onRetry={() => void list.refetch()}
				retrying={list.isFetching}
				title="The folder could not be listed"
			/>
		);
	const files = list.data.pages.flatMap((page) => page.items);
	if (files.length === 0)
		return (
			<Empty
				appearance="inline"
				title="This folder is empty"
				description="Files added to the Drive folder appear here."
			/>
		);
	return (
		<div className="grid gap-2">
			<ul className="m-0 grid list-none gap-1 p-0" aria-label="Drive files">
				{files.map((file) => {
					const isFolder = file.mimeType === DRIVE_FOLDER;
					return (
						<li key={file.id}>
							<Button
								variant={selected?.id === file.id ? "secondary" : "ghost"}
								className="w-full justify-between"
								disabled={isFolder}
								aria-pressed={selected?.id === file.id}
								onClick={() =>
									onSelect({
										id: file.id,
										name: file.name,
										mimeType: file.mimeType,
									})
								}
							>
								<span className="truncate">{file.name}</span>
								<span className="shrink-0 text-kumo-subtle">
									{isFolder ? "Folder" : file.mimeType.split("/").pop()}
								</span>
							</Button>
						</li>
					);
				})}
			</ul>
			{list.hasNextPage ? (
				<Button
					size="sm"
					variant="outline"
					loading={list.isFetchingNextPage}
					onClick={() => void list.fetchNextPage()}
				>
					Load more files
				</Button>
			) : null}
		</div>
	);
}

/**
 * Opens a connected Google Drive file or folder: a folder lists its direct
 * files, and a chosen file shows a text or PDF preview. The API rechecks the
 * member's access on every read.
 */
export function WorkspaceDriveBrowser({
	workspaceId,
	resource,
	open,
	onOpenChange,
}: {
	workspaceId: string;
	resource: OsWorkspaceResource;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const [picked, setPicked] = useState<DriveFile | null>(null);
	const isFolder = resource.resourceType === "folder";
	const selected: DriveFile | null = isFolder
		? picked
		: { id: null, name: resource.name, mimeType: null };
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle>{resource.name}</DialogTitle>
					<DialogDescription>
						{isFolder
							? "Files directly inside this connected Drive folder."
							: "A preview of this connected Drive file."}
					</DialogDescription>
				</DialogHeader>
				<div className="grid gap-3">
					{open && isFolder ? (
						<DriveFolderList
							workspaceId={workspaceId}
							resource={resource}
							selected={picked}
							onSelect={setPicked}
						/>
					) : null}
					{open && selected ? (
						<div className="grid gap-2">
							{isFolder ? (
								<Text as="p" role="label" className="m-0 truncate">
									{selected.name}
								</Text>
							) : null}
							<DriveFilePreview
								key={`${resource.id}:${selected.id ?? ""}`}
								workspaceId={workspaceId}
								resource={resource}
								file={selected}
							/>
						</div>
					) : null}
				</div>
			</DialogContent>
		</Dialog>
	);
}
