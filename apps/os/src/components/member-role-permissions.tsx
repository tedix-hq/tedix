import type { describeRolePermissions } from "@tedix/auth/rbac";
import {
	PERMISSION_GROUPS,
	type PermissionGroup,
} from "@tedix/auth/rbac-definitions";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";

const GROUP_LABELS: Record<PermissionGroup, string> = {
	apps: "Apps",
	tedis: "Tedis",
	os: "OS",
	team: "Organization",
	billing: "Billing",
	platform: "Platform",
};

export function MemberRolePermissions({
	permissions,
}: {
	permissions: ReturnType<typeof describeRolePermissions>;
}) {
	return (
		<Collapsible>
			<CollapsibleDefaultTrigger>
				What this role can do
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				<Surface className="grid grid-cols-1 gap-3 p-3 sm:grid-cols-2">
					{permissions.length === 0 ? (
						<Text role="body" tone="secondary">
							This role has no permissions.
						</Text>
					) : (
						PERMISSION_GROUPS.map((group) => {
							const inGroup = permissions.filter(
								(entry) => entry.group === group,
							);
							if (inGroup.length === 0) return null;
							return (
								<section key={group}>
									<Text
										as="h3"
										className="mb-1"
										role="caption"
										tone="secondary"
										weight="medium"
									>
										{GROUP_LABELS[group]}
									</Text>
									<ul className="space-y-1.5">
										{inGroup.map((entry) => (
											<li key={entry.permission}>
												<div className="flex flex-wrap items-baseline gap-2">
													<Text as="span" weight="medium">
														{entry.label}
													</Text>
													<Text as="code" role="label" tone="secondary">
														{entry.permission}
													</Text>
												</div>
												<Text role="label" tone="secondary">
													{entry.description}
												</Text>
											</li>
										))}
									</ul>
								</section>
							);
						})
					)}
				</Surface>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
