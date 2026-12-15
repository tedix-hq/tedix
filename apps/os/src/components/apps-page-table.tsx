import type {
	EligibilityBadge,
	EligibilityResult,
} from "@tedix/api-contract/schemas/app-gating";
import type { AppListItem } from "@tedix/api-contract/schemas/app";
import { DotsThree } from "@phosphor-icons/react";
import { useRef } from "react";
import { AppChip } from "@/components/app-chip";
import { AppLogo } from "@/components/app-logo";
import {
	appConnectHref,
	appMcpHost,
	BADGE_LABELS,
	badgeTone,
	toolCountLabel,
} from "@/components/apps-page-model";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLinkItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Link as KumoLink } from "@/components/kumo/link";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import type { InstalledAppRow } from "@/hooks/use-installed-apps";
import { sentenceCase } from "@/lib/format";

function InstalledAppLogo({
	app,
	providerLogoUrl,
}: {
	app: AppListItem;
	providerLogoUrl: string | null;
}) {
	return (
		<AppLogo
			id={app.slug}
			name={app.name}
			logoUrl={app.logoUrl}
			inheritedLogoUrl={app.inheritedLogoUrl}
			providerLogoUrl={providerLogoUrl}
			domain={app.domain}
			decorative
		/>
	);
}

function AppRowMain({
	app,
	eligibility,
}: {
	app: AppListItem;
	eligibility?: { badge: EligibilityBadge; result: EligibilityResult };
}) {
	return (
		<span className="grid min-w-0 gap-1">
			<span className="flex min-w-0 items-center gap-2">
				<Text as="strong" weight="medium" truncate>
					{app.name}
				</Text>
				{app.visibility === "disabled" ? (
					<span className="shrink-0 max-sm:sr-only">
						<AppChip tone="blocked">Turned off</AppChip>
					</span>
				) : null}
				{eligibility && eligibility.badge !== "ready" ? (
					<span className="shrink-0 max-sm:hidden">
						<AppChip tone={badgeTone(eligibility.badge)}>
							{sentenceCase(BADGE_LABELS[eligibility.badge])}
						</AppChip>
					</span>
				) : null}
			</span>
			{app.description ? (
				<Text
					as="span"
					role="label"
					tone="secondary"
					truncate
					className="max-sm:hidden"
				>
					{app.description}
				</Text>
			) : null}
		</span>
	);
}

function AppRowActions({
	app,
	connectQuery,
	onDetails,
}: {
	app: AppListItem;
	connectQuery: string | null;
	onDetails: (check: boolean, trigger: HTMLElement | null) => void;
}) {
	const trigger = useRef<HTMLButtonElement>(null);

	return (
		<div className="relative z-10 inline-flex items-center gap-1">
			{connectQuery != null && (
				<Button
					size="sm"
					role="link"
					aria-label={`Connect an account for ${app.name}`}
					render={
						<KumoLink variant="plain" href={appConnectHref(connectQuery)} />
					}
				>
					Connect
				</Button>
			)}
			<DropdownMenu>
				<DropdownMenuTrigger
					ref={trigger}
					render={
						<Button
							aria-label={`Actions for ${app.name}`}
							size="icon-sm"
							variant="ghost"
						/>
					}
				>
					<DotsThree size={20} weight="bold" aria-hidden />
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					<DropdownMenuLinkItem href={`/apps/${app.id}`}>
						Open
					</DropdownMenuLinkItem>
					<DropdownMenuItem onClick={() => onDetails(true, trigger.current)}>
						Check MCP
					</DropdownMenuItem>
					<DropdownMenuItem
						onClick={async () => {
							try {
								await navigator.clipboard.writeText(appMcpHost(app));
								toast.success("MCP address copied");
							} catch {
								toast.error("Could not copy the MCP address");
							}
						}}
					>
						Copy address
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => onDetails(false, trigger.current)}>
						Technical details
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

export function AppsTable({
	rows,
	eligibilityByAppId,
	onDetails,
}: {
	rows: readonly InstalledAppRow[];
	eligibilityByAppId: Record<
		string,
		{ badge: EligibilityBadge; result: EligibilityResult }
	>;
	onDetails: (
		app: AppListItem,
		check: boolean,
		trigger: HTMLElement | null,
	) => void;
}) {
	return (
		<Surface tier="panel" className="overflow-hidden">
			<Table scrollLabel="Installed apps" className="table-fixed">
				<TableHeader className="max-sm:sr-only">
					<TableRow>
						<TableHead>App</TableHead>
						<TableHead className="hidden w-36 sm:table-cell">Account</TableHead>
						<TableHead className="hidden w-36 sm:table-cell">Tools</TableHead>
						<TableHead className="w-34">
							<span className="sr-only">Actions</span>
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{rows.map(({ app, connection, connectQuery, providerLogoUrl }) => {
						const eligibility = eligibilityByAppId[app.id];
						return (
							<TableRow
								key={app.id}
								data-app-row=""
								className="relative isolate has-[a:focus-visible]:bg-kumo-tint"
							>
								<TableCell className="min-w-0 max-sm:px-2">
									<KumoLink
										href={`/apps/${app.id}`}
										variant="record"
										aria-label={`${app.name}, ${connection.label}`}
										className="static flex min-w-0 items-center gap-2 after:absolute after:inset-0 after:content-[''] focus-visible:ring-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-kumo-focus sm:gap-3"
									>
										<span className="relative shrink-0">
											<InstalledAppLogo
												app={app}
												providerLogoUrl={providerLogoUrl}
											/>
											<span
												aria-hidden
												data-tone={connection.tone}
												className="absolute -end-0.5 -bottom-0.5 size-2.5 rounded-full bg-kumo-line ring-2 ring-kumo-base data-[tone=done]:bg-kumo-success data-[tone=warn]:bg-kumo-warning sm:hidden"
											/>
										</span>
										<AppRowMain app={app} eligibility={eligibility} />
									</KumoLink>
								</TableCell>
								<TableCell className="hidden sm:table-cell">
									<AppChip tone={connection.tone}>{connection.label}</AppChip>
								</TableCell>
								<TableCell className="hidden whitespace-normal sm:table-cell">
									<Text as="span" role="label" tone="secondary">
										{eligibility
											? toolCountLabel(eligibility.result)
											: "Unavailable"}
									</Text>
								</TableCell>
								<TableCell className="text-right max-sm:w-[7.75rem] max-sm:px-2">
									<AppRowActions
										app={app}
										connectQuery={connectQuery}
										onDetails={(check, trigger) =>
											onDetails(app, check, trigger)
										}
									/>
								</TableCell>
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
		</Surface>
	);
}
