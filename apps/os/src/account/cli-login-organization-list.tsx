import type { DirectoryWorkspaceRecord } from "@tedix/api-contract/contracts/directory";
import { Button } from "@/components/kumo/button";
import { Card } from "@/components/kumo/card";
import { Checkbox } from "@/components/kumo/checkbox";
import { Text } from "@/components/kumo/text";
import { OrganizationMark } from "@/shared/organization-mark";
import { IDENTITY_JOURNEY_COPY } from "@/shared/identity-journey-copy";

/**
 * The organizations a CLI login can use: checkboxes when the CLI asks for
 * several organizations, or one button per organization when it asks for one.
 */
export function CliLoginOrganizationList({
	items,
	selectingMultiple,
	selectedSlugs,
	onSelectedSlugsChange,
	redirectingSlug,
	onChoose,
}: {
	items: readonly DirectoryWorkspaceRecord[];
	selectingMultiple: boolean;
	selectedSlugs: readonly string[];
	onSelectedSlugsChange: (update: (current: string[]) => string[]) => void;
	redirectingSlug: string | null;
	onChoose: (slug: string, tenant: string) => void;
}) {
	const redirecting = redirectingSlug !== null;
	return (
		<Card
			className="max-h-96 gap-0 divide-y divide-kumo-hairline overflow-y-auto p-0"
			render={<ul />}
		>
			{items.map((workspace) => {
				const org = workspace.org;
				const isRedirecting = redirectingSlug === org.slug;
				return (
					<li key={org.organizationId}>
						{selectingMultiple ? (
							<div className="px-3.5 py-3">
								<Checkbox
									checked={selectedSlugs.includes(org.slug)}
									disabled={
										redirecting ||
										!org.provisionComplete ||
										!org.descopeTenantId
									}
									onCheckedChange={(checked) =>
										onSelectedSlugsChange((current) =>
											checked
												? [...current, org.slug]
												: current.filter((slug) => slug !== org.slug),
										)
									}
									label={
										<span className="flex min-w-0 items-center gap-3">
											<OrganizationMark name={org.name} logoUrl={org.logoUrl} />
											<Text
												as="span"
												role="body"
												weight="medium"
												className="min-w-0 wrap-anywhere"
											>
												{org.name}
											</Text>
										</span>
									}
								/>
							</div>
						) : (
							<Button
								className="w-full justify-start gap-3 rounded-none px-3.5 py-3 font-normal!"
								disabled={
									redirecting || !org.provisionComplete || !org.descopeTenantId
								}
								multiline
								onClick={() => {
									if (org.descopeTenantId)
										onChoose(org.slug, org.descopeTenantId);
								}}
								variant="ghost"
							>
								<OrganizationMark name={org.name} logoUrl={org.logoUrl} />
								{/* Wrap rather than truncate: similar organization names
								    differ at the end, and touch screens have no hover. */}
								<Text
									as="span"
									role="body"
									weight="medium"
									className="min-w-0 flex-1 text-left wrap-anywhere"
								>
									{org.name}
								</Text>
								<Text
									as="span"
									role="label"
									tone="secondary"
									weight="semibold"
									className="shrink-0"
								>
									{isRedirecting
										? IDENTITY_JOURNEY_COPY.workspaceSelection.preparingLabel
										: !org.provisionComplete
											? "Provisioning"
											: org.descopeTenantId
												? IDENTITY_JOURNEY_COPY.workspaceSelection.continueLabel
												: "Sign-in not set up"}
								</Text>
							</Button>
						)}
					</li>
				);
			})}
		</Card>
	);
}
