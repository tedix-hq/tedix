import { useShareCopy } from "@/components/guest-app-copy";
import type { Translate } from "@tedix/widget-i18n";
import { sharedOutputContent } from "@/components/share-payload-checks";
import { ClientDraftReview } from "@/components/client-draft-review";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import {
	AppWindow,
	ArrowLeft,
	FileText,
	Lock,
	PresentationChart,
	Table,
	VideoCamera,
} from "@phosphor-icons/react";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { type ReactNode, useEffect, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { richTextOutline } from "@/components/document-outline";
import { OutputContentView } from "@/components/output-content";
import { SharedFileView } from "@/components/shared-file-view";

export type SharedWorkspaceFile = {
	id: string;
	title: string;
	kind: "document" | "sheet" | "presentation" | "video";
};

export type SharedWorkspaceApp = {
	id: string;
	name: string;
	description: string | null;
	/** It runs in the guest sandbox, so a visitor without an account may use it. */
	opensWithoutSignIn?: boolean;
};

const KIND: Record<SharedWorkspaceFile["kind"], typeof FileText> = {
	document: FileText,
	sheet: Table,
	presentation: PresentationChart,
	video: VideoCamera,
};

type OpenedFile =
	| { status: "loading"; file: SharedWorkspaceFile }
	| {
			status: "ready";
			file: SharedWorkspaceFile;
			content: OsOutputContent;
			/** The exact version on screen, when the link names one. */
			revisionId?: string;
	  }
	| { status: "unavailable"; file: SharedWorkspaceFile };

/** What a workspace link leaves out, in plain words, or null when nothing is. */
export function workspaceLeftOutText(
	hiddenFiles: number,
	appsNeedingSignIn: number,
	t: Translate,
): string | null {
	const counted = (key: string, count: number) =>
		count > 0 ? t(`${key}_${count === 1 ? "one" : "other"}`, { count }) : null;
	const files = counted("share_hidden_files", hiddenFiles);
	const apps = counted("share_locked_apps", appsNeedingSignIn);
	if (files && apps) return t("share_left_out_both", { files, apps });
	const only = files ?? apps;
	return only ? `${only}.` : null;
}

/**
 * A workspace shared with "Anyone with the link": its documents, sheets and
 * slides to read, and its apps, read-only. Apps that run in the guest
 * sandbox open for use; the others are listed but need a sign-in. Files
 * holding data from connected accounts never reach this page; it only says
 * how many were left out.
 */
export function SharedWorkspaceContents(props: {
	files: SharedWorkspaceFile[];
	apps: SharedWorkspaceApp[];
	hiddenFileCount: number;
	noun?: "workspace" | "folder";
	sessionToken?: string;
	/** A client share: the named client may comment on and approve each file. */
	clientReview?: boolean;
	loadPreview?: (outputId: string) => Promise<OsOutputContent>;
	onOpenApp?: (appId: string) => void;
	appView?: ReactNode;
}) {
	const { t } = useShareCopy();
	const noun = props.noun ?? "workspace";
	const [openedFile, setOpened] = useState<OpenedFile | null>(null);
	const opened = props.files.some(({ id }) => id === openedFile?.file.id)
		? openedFile
		: null;
	const navigationWidth = props.loadPreview ? "lg:w-44" : "lg:w-80";
	const sessionToken = props.sessionToken;
	const openedId = opened?.file.id ?? null;
	const hasDocumentTitle =
		opened?.status === "ready" &&
		opened.content.kind === "document" &&
		richTextOutline(opened.content.richText.content).some(
			(heading) => heading.text === opened.file.title.trim(),
		);
	const [showNavigation, setShowNavigation] = useState(false);
	useEffect(() => {
		if (!opened || opened.status !== "loading") return;
		let alive = true;
		const load = props.loadPreview
			? props.loadPreview(opened.file.id).then((content) => ({ content }))
			: fetch("/api/os-shared/output", {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						sessionToken: props.sessionToken,
						outputId: opened.file.id,
					}),
				}).then((response) =>
					response.ok
						? response.json().then((answer: unknown) => {
								const id = asRecord(asRecord(answer)?.revision)?.id;
								return {
									content: sharedOutputContent(answer),
									revisionId: typeof id === "string" ? id : undefined,
								};
							})
						: Promise.reject(new Error("unavailable")),
				);
		load.then(
			(loaded) => {
				if (alive)
					setOpened({
						status: "ready",
						file: opened.file,
						...loaded,
					});
			},
			() => {
				if (alive) setOpened({ status: "unavailable", file: opened.file });
			},
		);
		return () => {
			alive = false;
		};
	}, [opened, props.sessionToken, props.loadPreview]);

	const appsNeedingSignIn = props.apps.filter(
		(app) => !app.opensWithoutSignIn,
	).length;
	const leftOut = workspaceLeftOutText(
		props.hiddenFileCount,
		appsNeedingSignIn,
		t,
	);
	const empty = props.files.length === 0 && props.apps.length === 0;

	return (
		<div
			className="flex flex-1 flex-col gap-4 lg:min-h-0 lg:flex-row"
			data-shared-workspace
		>
			<Surface
				tier="panel"
				render={
					<nav
						aria-label={t(
							noun === "folder" ? "share_in_folder" : "share_in_workspace",
						)}
					/>
				}
				className={`grid content-start gap-6 p-3 lg:shrink-0 lg:overflow-y-auto ${navigationWidth}${!showNavigation && (opened || props.appView) ? " max-lg:hidden" : ""}`}
			>
				{leftOut ? (
					<Text
						as="p"
						role="label"
						tone="secondary"
						className="m-0 flex gap-2"
						data-shared-left-out
					>
						<Lock size={14} aria-hidden className="mt-0.5 shrink-0" />
						<span>{leftOut}</span>
					</Text>
				) : null}
				{empty ? (
					<Text as="p" role="body" tone="secondary" className="m-0">
						{t(
							noun === "folder"
								? "share_folder_empty"
								: "share_workspace_empty",
						)}
					</Text>
				) : null}
				{props.apps.length > 0 ? (
					<section className="grid gap-1" aria-label={t("share_apps")}>
						<Text as="h2" role="label" tone="strong" className="m-0 px-3">
							{t("share_apps")}
						</Text>
						<ul className="m-0 grid list-none gap-0.5 p-0">
							{props.apps.map((app) => (
								<li key={app.id} data-shared-app={app.id}>
									<Button
										variant="ghost"
										className="h-auto min-h-11 w-full justify-start py-2 text-left"
										disabled={!app.opensWithoutSignIn || !props.onOpenApp}
										onClick={() => {
											setOpened(null);
											setShowNavigation(false);
											props.onOpenApp?.(app.id);
										}}
										aria-label={t("share_open_app_named", { name: app.name })}
									>
										<AppWindow size={16} aria-hidden className="shrink-0" />
										<span className="grid min-w-0 flex-1">
											<span className="truncate">{app.name}</span>
											<Text
												as="span"
												role="label"
												tone="secondary"
												className="truncate"
											>
												{app.opensWithoutSignIn
													? (app.description ?? t("share_app"))
													: t("share_app_needs_sign_in")}
											</Text>
										</span>
									</Button>
								</li>
							))}
						</ul>
					</section>
				) : null}
				{props.files.length > 0 ? (
					<section className="grid gap-1" aria-label={t("share_files")}>
						<Text as="h2" role="label" tone="strong" className="m-0 px-3">
							{t("share_files")}
						</Text>
						<ul className="m-0 grid list-none gap-0.5 p-0">
							{props.files.map((file) => {
								const kind = KIND[file.kind] ? file.kind : "document";
								const Icon = KIND[kind];
								const selected = file.id === openedId;
								return (
									<li key={file.id}>
										<Button
											variant={selected ? "secondary" : "ghost"}
											className="h-auto min-h-11 w-full justify-start py-2 text-left"
											aria-current={selected ? "true" : undefined}
											onClick={() => {
												setShowNavigation(false);
												setOpened({ status: "loading", file });
											}}
											data-shared-file={file.id}
										>
											<Icon size={16} aria-hidden className="shrink-0" />
											<span className="grid min-w-0 flex-1">
												<span className="truncate">{file.title}</span>
												<Text as="span" role="label" tone="secondary">
													{t(`share_kind_${kind}`)}
												</Text>
											</span>
										</Button>
									</li>
								);
							})}
						</ul>
					</section>
				) : null}
			</Surface>
			<section
				aria-label={opened ? opened.file.title : t("share_reader")}
				className={`flex min-w-0 flex-1 flex-col gap-3 lg:min-h-0 lg:overflow-y-auto${!showNavigation && (opened || props.appView) ? "" : " max-lg:hidden"}`}
				data-shared-reader
			>
				{opened || props.appView ? (
					<Button
						variant="ghost"
						size="sm"
						className="self-start lg:hidden"
						onClick={() => {
							setOpened(null);
							setShowNavigation(true);
						}}
						data-shared-back
					>
						<ArrowLeft size={14} aria-hidden />{" "}
						{t(noun === "folder" ? "share_all_files" : "share_all_files_apps")}
					</Button>
				) : null}
				{opened ? (
					<>
						{!hasDocumentTitle ? (
							<Text as="h2" role="section" className="m-0">
								{opened.file.title}
							</Text>
						) : null}
						{opened.status === "loading" ? (
							<Text as="p" role="body" tone="secondary" className="m-0">
								{t("share_opening")}
							</Text>
						) : opened.status === "unavailable" ? (
							<Alert variant="warning">
								<AlertTitle>{t("share_file_gone")}</AlertTitle>
								<AlertDescription>{t("share_file_gone_hint")}</AlertDescription>
							</Alert>
						) : (
							<>
								{props.clientReview && sessionToken && opened.revisionId ? (
									<ClientDraftReview
										key={`${opened.file.id}:${opened.revisionId}`}
										sessionToken={sessionToken}
										outputId={opened.file.id}
										revisionId={opened.revisionId}
									/>
								) : null}
								<div className="shared-reader-output" data-shared-output>
									<OutputContentView
										content={opened.content}
										hideSpeakerNotes
										renderFile={
											sessionToken
												? () => (
														<SharedFileView
															sessionToken={sessionToken}
															outputId={opened.file.id}
														/>
													)
												: undefined
										}
									/>
								</div>
							</>
						)}
					</>
				) : props.appView ? (
					props.appView
				) : (
					<Text
						as="p"
						role="body"
						tone="secondary"
						className="m-0 grid flex-1 place-items-center"
					>
						{props.files.length > 0 ? t("share_choose_file") : ""}
					</Text>
				)}
			</section>
		</div>
	);
}
