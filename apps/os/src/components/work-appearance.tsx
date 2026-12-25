import { decisionText } from "@/shared/os-copy-decisions";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	workSourceManifest,
	workViewRole,
} from "@tedix/api-contract/assets/work-view-blueprint";
import { ActivityFeedConfigSchema } from "@tedix/api-contract/schemas/os-activity-feed";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import { useId, useState } from "react";
import { osApi } from "@/lib/api";
import { appRuntimeSettings } from "@/lib/app-runtime-context";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	appRuntimeCodeQueryOptions,
	canvasGadgetDetailQueryOptions,
} from "@/lib/query-options/workspace-apps";
import { defaultWorkApps, type WorkApp } from "@/lib/use-work-apps";
import { Button } from "./kumo/button";
import {
	Dialog,
	DialogContent,
	DialogTitle,
	DialogTrigger,
} from "./kumo/dialog";
import { Input } from "./kumo/input";
import { Label } from "./kumo/label";
import { Link } from "./kumo/link";
import { SegmentedControl } from "./kumo/segmented-control";
import { Text } from "./kumo/text";

type Props = { role: "feed" | "deck"; installed?: WorkApp };

export function WorkAppearance(props: Props) {
	const [open, setOpen] = useState(false);
	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger render={<Button variant="ghost" />}>
				{decisionText("Customize")}
			</DialogTrigger>
			{open && <AppearanceForm {...props} close={() => setOpen(false)} />}
		</Dialog>
	);
}

function AppearanceForm({
	role,
	installed,
	close,
}: Props & { close: () => void }) {
	const [basis] = useState(installed);
	const feed = role === "feed";
	const sourceConfig = basis?.manifest.config;
	const pageSizeSchema = ActivityFeedConfigSchema.shape.pageSize;
	const [pageSize, setPageSize] = useState(
		String(
			pageSizeSchema.safeParse(sourceConfig?.pageSize).data ??
				pageSizeSchema.parse(undefined),
		),
	);
	const [cardLayout, setCardLayout] = useState<"compact" | "full">(
		sourceConfig?.cardLayout === "compact" ? "compact" : "full",
	);
	const fieldId = useId();
	const page = pageSizeSchema.safeParse(Number(pageSize));
	const client = useQueryClient();
	const save = useMutation({
		mutationFn: async () => {
			let target = basis && {
				gadget: basis.gadget,
				currentRevision: basis.revision,
			};
			if (!target) {
				const { workspaceId } =
					await osApi.osWorkspaces.gadgets.installWorkDefaults({});
				const { items } = await osApi.osWorkspaces.gadgets.workApps({
					limit: 100,
					organizationOnly: true,
					entry: defaultWorkApps[role].entry,
				});
				target = items.find(({ gadget, currentRevision }) => {
					const source = workSourceManifest(currentRevision.manifest);
					return (
						gadget.workspaceId === workspaceId &&
						source.navigation?.work === role
					);
				});
				if (!target)
					throw new Error("The Work app could not be found after setup.");
			}

			const {
				gadget: { id: gadgetId, workspaceId },
				currentRevision,
			} = target;
			const manifest = currentRevision.manifest;
			const runtime = workViewRole(manifest) === role;
			const config = {
				...workSourceManifest(manifest).config,
				...(feed
					? { pageSize: pageSizeSchema.parse(Number(pageSize)) }
					: { cardLayout }),
			};
			let files;
			let next: OsGadgetManifest = { ...manifest, config };
			if (runtime) {
				const { code } = await client.fetchQuery(
					appRuntimeCodeQueryOptions(workspaceId, gadgetId, currentRevision.id),
				);
				if (!code)
					throw new Error("The Work app's saved files could not be loaded.");
				files = code.files;
				next = {
					...manifest,
					config: {
						...manifest.config,
						settings: { ...appRuntimeSettings(manifest), workConfig: config },
					},
				};
			}
			return osApi.osWorkspaces.gadgets.revise({
				workspaceId,
				gadgetId,
				expectedRevision: currentRevision.revision,
				manifest: next,
				...(files ? { files } : {}),
			});
		},
		onSuccess: async ({ gadget }) => {
			await Promise.all([
				client.invalidateQueries({ queryKey: osQueryKeys.workApps() }),
				client.invalidateQueries(
					canvasGadgetDetailQueryOptions(gadget.workspaceId, gadget.id),
				),
			]);
			close();
		},
		onError: () =>
			client.invalidateQueries({ queryKey: osQueryKeys.workApps() }),
	});

	return (
		<DialogContent size="sm">
			<DialogTitle>
				{feed
					? "Activity for your organization"
					: "Decision cards for your organization"}
			</DialogTitle>
			<form
				className="grid gap-4"
				onSubmit={(event) => {
					event.preventDefault();
					if ((!feed || page.success) && !save.isPending) save.mutate();
				}}
			>
				{feed ? (
					<div className="grid gap-1">
						<Label htmlFor={fieldId}>Posts to show at a time</Label>
						<Input
							id={fieldId}
							type="number"
							min={5}
							max={50}
							required
							value={pageSize}
							onChange={(event) => setPageSize(event.target.value)}
						/>
					</div>
				) : (
					<SegmentedControl
						ariaLabel="Default card layout"
						value={cardLayout}
						onValueChange={setCardLayout}
						options={[
							{ value: "compact", label: "Compact" },
							{ value: "full", label: "Full" },
						]}
					/>
				)}
				{save.error && (
					<div role="alert">
						<Text tone="error">{errorMessage(save.error)}</Text>
					</div>
				)}
				<div className="flex items-center justify-between gap-3">
					{basis && (
						<Link
							href={`/workspace/${basis.gadget.workspaceId}?workpiece=gadget:${basis.gadget.id}&pane=workpiece`}
						>
							Open gadget
						</Link>
					)}
					<Button
						className="ms-auto"
						type="submit"
						disabled={feed && !page.success}
						loading={save.isPending}
					>
						Save
					</Button>
				</div>
			</form>
		</DialogContent>
	);
}
