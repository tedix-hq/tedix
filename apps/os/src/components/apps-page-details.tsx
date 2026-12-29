import type {
	EligibilityBadge,
	EligibilityResult,
} from "@tedix/api-contract/schemas/app-gating";
import type { AppListItem } from "@tedix/api-contract/schemas/app";
import { Pulse } from "@phosphor-icons/react";
import { Fragment } from "react";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Text } from "@/components/kumo/text";
import {
	appMcpHost,
	BADGE_LABELS,
	toolCountLabel,
	visibilityLabel,
	type AppServiceCheck,
	type AppStatus,
} from "@/components/apps-page-model";
import { sentenceCase } from "@/lib/format";

function AppServiceDetail({ check }: { check?: AppServiceCheck }) {
	if (!check) return null;
	return (
		<Text as="p" role="caption" tone="secondary" className="m-0">
			{check.detail} Provider API health and credential usability were not
			tested.
			{check.toolCount != null
				? ` ${check.toolCount} live ${check.toolCount === 1 ? "tool" : "tools"}.`
				: ""}
		</Text>
	);
}

export function AppTechnicalDetails({
	app,
	eligibility,
	gateway,
	service,
	check,
	onCheck,
}: {
	app: AppListItem;
	eligibility?: { badge: EligibilityBadge; result: EligibilityResult };
	gateway: AppStatus;
	service: AppStatus;
	check?: AppServiceCheck;
	onCheck: () => void;
}) {
	const checking = check?.status === "checking";
	const facts = [
		["Address", appMcpHost(app)],
		["Identifier", app.slug],
		["Visibility", sentenceCase(visibilityLabel(app.visibility))],
		...(eligibility
			? [
					["Requirements", sentenceCase(BADGE_LABELS[eligibility.badge])],
					[
						"Tools",
						app.noSignIn
							? "See live tools in the app"
							: toolCountLabel(eligibility.result),
					],
				]
			: []),
		["Gateway", gateway.label],
		["MCP service", service.label],
	];
	return (
		<div className="grid justify-items-start gap-3">
			<dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 type-tedix-control">
				{facts.map(([term, value]) => (
					<Fragment key={term}>
						<dt className="text-kumo-subtle">{term}</dt>
						<dd className="m-0 wrap-anywhere">{value}</dd>
					</Fragment>
				))}
			</dl>
			<AppServiceDetail check={check} />
			<Button
				size="sm"
				variant="outline"
				aria-label={`${checking ? "Checking" : "Check"} MCP service for ${app.name}`}
				disabled={checking}
				onClick={onCheck}
			>
				<Pulse size={15} aria-hidden />
				{checking ? "Checking…" : "Check MCP"}
			</Button>
		</div>
	);
}

export type AppDetailsState = {
	appId: string;
	open: boolean;
	trigger: HTMLElement | null;
};

export function AppTechnicalDetailsDialog({
	details,
	app,
	eligibility,
	gateway,
	service,
	check,
	onOpenChange,
	onCheck,
}: {
	details: AppDetailsState | null;
	app?: AppListItem;
	eligibility?: { badge: EligibilityBadge; result: EligibilityResult };
	gateway?: AppStatus;
	service?: AppStatus;
	check?: AppServiceCheck;
	onOpenChange: (open: boolean) => void;
	onCheck: (app: AppListItem) => void;
}) {
	return (
		<Dialog open={Boolean(details?.open && app)} onOpenChange={onOpenChange}>
			<DialogContent
				finalFocus={() =>
					details?.trigger?.isConnected ? details.trigger : true
				}
			>
				<DialogHeader>
					<DialogTitle>
						Technical details{app ? ` · ${app.name}` : ""}
					</DialogTitle>
				</DialogHeader>
				{app && gateway && service && (
					<AppTechnicalDetails
						app={app}
						eligibility={eligibility}
						gateway={gateway}
						service={service}
						check={check}
						onCheck={() => onCheck(app)}
					/>
				)}
			</DialogContent>
		</Dialog>
	);
}
