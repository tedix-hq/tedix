import { CaretRight } from "@phosphor-icons/react";
import {
	Collapsible,
	CollapsibleTrigger,
	CollapsibleContent,
} from "@/components/kumo/collapsible";
import { Badge } from "@/components/kumo/badge";
import { CodeInline } from "@/components/kumo/code";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Input } from "@/components/kumo/input";
import { Checkbox } from "@/components/kumo/checkbox";
import { useState } from "react";
import {
	groupConsentPermissions,
	type ConsentPermission,
} from "@/shared/consent-permissions";

export function ConsentPermissionGroups({
	permissions,
	selectedScopes,
	onSelectionChange,
	expandHighRisk = true,
	showTotal = true,
}: {
	permissions: readonly ConsentPermission[];
	selectedScopes?: readonly string[];
	onSelectionChange?: (scopes: string[]) => void;
	expandHighRisk?: boolean;
	showTotal?: boolean;
}) {
	const [search, setSearch] = useState("");
	const selected = new Set(selectedScopes);
	const term = search.trim().toLowerCase();
	const groups = groupConsentPermissions(permissions)
		.map((group) => ({
			...group,
			permissions: group.permissions.filter((permission) =>
				`${group.name} ${permission.name} ${permission.description}`
					.toLowerCase()
					.includes(term),
			),
		}))
		.filter((group) => group.permissions.length > 0);
	const permissionCount = term
		? groups.reduce((count, group) => count + group.permissions.length, 0)
		: permissions.length;
	return (
		<div className="grid gap-3">
			{permissions.length > 6 ? (
				<Input
					type="search"
					aria-label="Search permissions"
					placeholder="Search permissions…"
					value={search}
					onChange={(event) => setSearch(event.target.value)}
				/>
			) : null}
			{(term || (showTotal && !onSelectionChange)) && permissionCount > 0 ? (
				<Text role="label" tone="secondary">
					{`${permissionCount}${term ? " matching" : ""} permission${permissionCount === 1 ? "" : "s"}`}
				</Text>
			) : null}
			{term && permissionCount === 0 ? (
				<Text role="body" tone="secondary">
					No permissions match your search.
				</Text>
			) : null}
			<div
				className={
					onSelectionChange
						? "grid gap-2"
						: "grid max-h-96 auto-rows-max gap-2 overflow-y-auto pr-1"
				}
			>
				{groups.map((group) => (
					<Surface
						key={`${group.name}:${(expandHighRisk && group.highRisk) || Boolean(term)}`}
						className="min-w-0 overflow-hidden bg-kumo-tint"
						render={
							<Collapsible
								defaultOpen={
									(expandHighRisk && group.highRisk) || Boolean(term)
								}
							/>
						}
					>
						<CollapsibleTrigger className="group/disclosure w-full justify-between gap-2 px-3 py-3">
							<CaretRight
								size={14}
								aria-hidden
								className="shrink-0 transition-transform group-data-[panel-open]/disclosure:rotate-90 motion-reduce:transition-none"
							/>
							<span className="grid min-w-0 gap-0.5 text-left">
								<Text as="span" role="body" weight="semibold">
									{group.name}
								</Text>
								<Text as="span" role="label" tone="secondary">
									{
										(
											group.permissions.find(
												(permission) => permission.authority === "read",
											) ?? group.permissions[0]
										)?.description
									}
								</Text>
							</span>
							<span className="ml-auto inline-flex shrink-0 items-center">
								<Badge variant="secondary">
									{onSelectionChange
										? `${group.permissions.filter((permission) => selected.has(permission.name)).length} selected`
										: group.permissions.length}
								</Badge>
							</span>
						</CollapsibleTrigger>
						<CollapsibleContent keepMounted>
							<ul className="grid divide-y divide-kumo-line border-kumo-line border-t">
								{group.permissions.map((permission) => (
									<li
										key={permission.name}
										className="flex flex-wrap items-start gap-2 px-3 py-3 [&>div:first-child]:min-w-0 [&>div:first-child]:flex-1"
									>
										{onSelectionChange ? (
											<Checkbox
												checked={selected.has(permission.name)}
												disabled={permission.required}
												label={permission.description}
												onCheckedChange={(checked) => {
													const next = new Set(selected);
													if (checked) next.add(permission.name);
													else next.delete(permission.name);
													onSelectionChange(
														permissions
															.filter((candidate) => next.has(candidate.name))
															.map((candidate) => candidate.name),
													);
												}}
											/>
										) : (
											<Text
												as="span"
												role="body"
												className="min-w-0 flex-1 wrap-anywhere"
											>
												{permission.description}
											</Text>
										)}
										{permission.required ? (
											<Badge variant="secondary">Required</Badge>
										) : null}
										<PermissionAuthority permission={permission} />
									</li>
								))}
							</ul>
						</CollapsibleContent>
					</Surface>
				))}
			</div>
			{permissions.length > 0 ? (
				<Collapsible>
					<CollapsibleTrigger className="group/disclosure">
						<CaretRight
							size={14}
							aria-hidden
							className="shrink-0 transition-transform group-data-[panel-open]/disclosure:rotate-90 motion-reduce:transition-none"
						/>
						Permission codes
					</CollapsibleTrigger>
					<CollapsibleContent keepMounted>
						<ul className="grid gap-1 pt-2">
							{permissions.map((permission) => (
								<li key={permission.name}>
									<CodeInline tone="secondary" className="break-all">
										{permission.name}
									</CodeInline>
								</li>
							))}
						</ul>
					</CollapsibleContent>
				</Collapsible>
			) : null}
		</div>
	);
}

function PermissionAuthority({
	permission,
}: {
	permission: ConsentPermission;
}) {
	if (permission.admin) return <Badge variant="error">Admin</Badge>;
	if (permission.authority === "read")
		return <Badge variant="secondary">Read</Badge>;
	if (permission.authority === "write" || permission.authority === "execute")
		return <Badge variant="secondary">Write</Badge>;
	return null;
}
