import { useEffect, useRef, useState } from "react";
import { decodeTextFile } from "@tedix/api-contract/utils/workspace-file-text";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { EditableFileCopy } from "@/components/editable-file-copy";
import type { SheetSourceLocator } from "@tedix/api-contract/schemas/os-sheet-source";

/** Read only the start of larger files; one long block would stall the page. */
export const TEXT_PREVIEW_MAX_BYTES = 512 * 1024;
const TEXT_COPY_MAX_BYTES = 1024 * 1024;

type TextCopySource = {
	filename: string;
	size: number;
	getUrl: () => Promise<string>;
};

type Loaded =
	| { status: "loading" }
	| { status: "error"; message: string }
	| { status: "ready"; text: string };

/**
 * A read-only look at an uploaded text, Markdown, JSON or code file, shown as
 * the plain text it holds. A file whose bytes are not text is never shown.
 */
export function TextFilePreview({
	workspaceId,
	resourceId,
	partial,
	url,
	copy,
	sourceLocator,
}: {
	workspaceId: string;
	resourceId: string;
	partial: boolean;
	url: string;
	copy?: TextCopySource;
	sourceLocator?: Extract<SheetSourceLocator, { kind: "text" }>;
}) {
	const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
	const passage = useRef<HTMLElement>(null);
	useEffect(() => {
		passage.current?.scrollIntoView({ block: "nearest" });
	}, [loaded, sourceLocator]);
	// The signed link rotates while the file stays the same; read it once.
	const latestUrl = useRef(url);
	latestUrl.current = url;
	useEffect(() => {
		const controller = new AbortController();
		setLoaded({ status: "loading" });
		void (async () => {
			let next: Loaded;
			try {
				const response = await fetch(latestUrl.current, {
					signal: controller.signal,
					headers: partial
						? { Range: `bytes=0-${TEXT_PREVIEW_MAX_BYTES - 1}` }
						: undefined,
				});
				if (!response.ok || (partial && response.status !== 206)) {
					await response.body?.cancel();
					throw new Error("Preview unavailable");
				}
				const bytes = new Uint8Array(await response.arrayBuffer());
				// A range can end inside a UTF-8 character. Leave that character buffered.
				const text =
					partial && !bytes.includes(0)
						? new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
								stream: true,
							})
						: decodeTextFile(bytes);
				next =
					text === null
						? { status: "error", message: "This file is not readable text." }
						: { status: "ready", text };
			} catch {
				next = { status: "error", message: "The file could not be read." };
			}
			if (!controller.signal.aborted) setLoaded(next);
		})();
		return () => {
			controller.abort();
		};
	}, [workspaceId, resourceId, partial]);

	if (loaded.status === "loading")
		return (
			<Text as="p" role="body" tone="secondary">
				Reading file…
			</Text>
		);
	if (loaded.status === "error")
		return (
			<Text as="p" role="body">
				{loaded.message} Download it to open it.
			</Text>
		);
	const lines = sourceLocator ? loaded.text.split(/\r\n|\n|\r/) : [];
	if (partial) lines.pop();
	const located = sourceLocator && sourceLocator.lastLine <= lines.length;
	return (
		<>
			{copy && (
				<TextFileCopy
					key={`${workspaceId}/${resourceId}`}
					workspaceId={workspaceId}
					resourceId={resourceId}
					source={copy}
				/>
			)}
			{partial && (
				<Text as="p" role="body" tone="secondary">
					Showing the first 512 KiB. Download the file to read the rest.
				</Text>
			)}
			{sourceLocator && !located && (
				<Text as="p" role="body">
					These lines are outside the preview. Download the original to check
					the passage.
				</Text>
			)}
			{!partial && !loaded.text.trim() ? (
				<Text as="p" role="body" tone="secondary">
					This file is empty.
				</Text>
			) : (
				<Surface
					render={
						<pre
							data-text-preview
							// A scrolling block must be reachable by keyboard.
							tabIndex={0}
						/>
					}
					className="m-0 max-h-[70vh] overflow-auto whitespace-pre-wrap wrap-anywhere p-3 type-tedix-body"
				>
					{located ? (
						<>
							{lines
								.slice(0, sourceLocator.firstLine - 1)
								.map((line) => line + "\n")
								.join("")}
							<mark
								ref={passage}
								className="bg-kumo-tint text-kumo-default ring-1 ring-kumo-brand"
							>
								{lines
									.slice(sourceLocator.firstLine - 1, sourceLocator.lastLine)
									.join("\n")}
							</mark>
							{sourceLocator.lastLine < lines.length &&
								"\n" + lines.slice(sourceLocator.lastLine).join("\n")}
						</>
					) : (
						loaded.text
					)}
				</Surface>
			)}
		</>
	);
}

function TextFileCopy({
	workspaceId,
	resourceId,
	source,
}: {
	workspaceId: string;
	resourceId: string;
	source: TextCopySource;
}) {
	const extension = /\.(md|markdown|txt)$/i.exec(source.filename);
	if (!extension) return null;
	if (source.size > TEXT_COPY_MAX_BYTES)
		return (
			<Text as="p" role="body" tone="warning">
				This file is larger than 1 MiB. Split it into smaller files and upload
				them to make editable copies.
			</Text>
		);
	const format = extension[1]?.toLowerCase() === "txt" ? "plain" : "markdown";
	const title = source.filename
		.slice(0, extension.index)
		.trim()
		.slice(0, 120)
		.toWellFormed()
		.trimEnd();
	return (
		<EditableFileCopy
			workspaceId={workspaceId}
			resourceId={resourceId}
			title={title || "Untitled"}
			kind="document"
			changes={
				format === "markdown"
					? [
							"Picture references stay as text. Tedix doesn’t load pictures from other sites.",
						]
					: undefined
			}
			prepare={async () => {
				const { readTextFileCopy } = await import("@/lib/text-file-copy");
				return {
					content: await readTextFileCopy(
						await source.getUrl(),
						format,
						TEXT_COPY_MAX_BYTES,
					),
				};
			}}
		/>
	);
}
