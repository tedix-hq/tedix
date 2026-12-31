import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { LeaveOrganizationAction } from "@/account/leave-organization-action";
import { OrganizationLogoUpload } from "@/components/organization-logo-upload";
import { EntityAvatar } from "@/shared/entity-avatar";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import {
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SectionDescription,
	SettingsSection,
} from "@/components/kumo/page";
import { SettingsRows } from "@/components/kumo/settings-row";
import { ListState } from "@/components/list-state";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { germanCopy } from "@/shared/os-copy-de";

export function AccountOrganizationsApp() {
	const [offset, setOffset] = useState(0);
	const cache = useQueryClient();
	const organizations = useQuery(
		osQuery.organizations.listAllMine.queryOptions({
			input: { activeOnly: true, limit: 50, offset },
		}),
	);
	const data = organizations.data;
	const refresh = () => {
		for (const queryKey of [
			osQueryKeys.organizationsAllMine(),
			osQueryKeys.organizationsOsMine(),
			osQueryKeys.organizationDetail(),
			osQueryKeys.operationalContext(),
			osQuery.directory.key(),
		])
			void cache.invalidateQueries({ queryKey });
	};
	return (
		<SettingsSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>
						{germanCopy("Your organizations", "Deine Organisationen")}
					</SectionTitle>
					<SectionDescription>
						{germanCopy(
							"Manage your memberships and set a logo for any organization you own or administer.",
							"Verwalte deine Mitgliedschaften und lege ein Logo für Organisationen fest, die dir gehören oder die du verwaltest.",
						)}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<ListState
				query={organizations}
				label="organizations"
				rowClassName="h-24"
				isEmpty={data?.pagination.total === 0}
				empty={
					<Text as="p" tone="secondary">
						{germanCopy(
							"You have no active organization memberships.",
							"Du hast keine aktiven Organisationsmitgliedschaften.",
						)}
					</Text>
				}
			>
				{data && data.data.length > 0 && (
					<SettingsRows>
						{data.data.map((organization) => (
							<div
								key={organization.organizationId}
								className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
							>
								{organization.member.status === "active" &&
								["owner", "admin"].includes(organization.member.role) ? (
									<OrganizationLogoUpload
										organizationId={organization.organizationId}
										currentImageUrl={organization.organizationLogoUrl}
										fallbackText={organization.organizationName}
										title={organization.organizationName}
										onChanged={refresh}
									/>
								) : (
									<div className="flex items-center gap-3">
										<EntityAvatar
											id={organization.organizationId}
											name={organization.organizationName}
											image={organization.organizationLogoUrl}
											kind="workspace"
										/>
										<div className="min-w-0">
											<Text as="p" className="wrap-anywhere">
												{organization.organizationName}
											</Text>
											<Text as="p" role="label" tone="secondary">
												{germanCopy(
													"An owner or admin can change this logo.",
													"Die Administration oder der Eigentümer kann dieses Logo ändern.",
												)}
											</Text>
										</div>
									</div>
								)}
								<LeaveOrganizationAction
									organizationId={organization.organizationId}
									organizationName={organization.organizationName}
									organizationSlug={organization.organizationSlug}
									onLeft={() => {
										if (data.data.length === 1 && offset > 0)
											setOffset(offset - 50);
										refresh();
									}}
								/>
							</div>
						))}
					</SettingsRows>
				)}
				{data && data.pagination.total > 50 && (
					<div className="flex justify-end gap-2">
						<Button
							size="sm"
							variant="outline"
							disabled={offset === 0}
							onClick={() => setOffset(offset - 50)}
						>
							{germanCopy("Previous", "Zurück")}
						</Button>
						<Button
							size="sm"
							variant="outline"
							disabled={offset + 50 >= data.pagination.total}
							onClick={() => setOffset(offset + 50)}
						>
							{germanCopy("Next", "Weiter")}
						</Button>
					</div>
				)}
			</ListState>
		</SettingsSection>
	);
}
