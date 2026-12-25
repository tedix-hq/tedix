import { useState } from "react";
import type {
	RoutingProfileScope,
	RoutingProfileTarget,
} from "@tedix/api-contract/schemas/routing-profile";
import { Button } from "@/components/kumo/button";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { Input } from "@/components/kumo/input";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { ProfileEditor } from "@/components/routing-profile-editor";

const SCOPES = [
	{ value: "organization", label: "Organization" },
	{ value: "project", label: "Project" },
	{ value: "owner", label: "Work owner" },
] as const;

export function RoutingProfilePanel() {
	const [scope, setScope] = useState<RoutingProfileScope>("organization");
	const [scopeId, setScopeId] = useState("");
	const [selectedId, selectId] = useState("");
	const target: RoutingProfileTarget =
		scope === "organization" ? { scope } : { scope, scopeId: selectedId };
	return (
		<SettingsSection aria-label="Routing profile">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Routing profile</SectionTitle>
					<SectionDescription>
						Tedix picks the route with the best measured success rate on this
						kind of Work. Until some route has 5 results, it uses the default
						route. Routes switched off are never picked. Work owner settings
						take precedence over project and organization settings.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-4">
				<SettingsForm
					className="flex flex-wrap items-end gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						selectId(scopeId.trim());
					}}
				>
					<div className="min-w-40">
						<KumoSelect<RoutingProfileScope>
							label="Profile scope"
							value={scope}
							items={[...SCOPES]}
							onValueChange={(next) => {
								if (!next) return;
								setScope(next);
								setScopeId("");
								selectId("");
							}}
						/>
					</div>
					{scope !== "organization" && (
						<>
							<div className="min-w-56">
								<Input
									label={
										scope === "project" ? "Project ID" : "Work owner's user ID"
									}
									value={scopeId}
									onChange={(event) => setScopeId(event.target.value)}
									maxLength={128}
									required
								/>
							</div>
							<Button
								type="submit"
								variant="outline"
								disabled={!scopeId.trim()}
							>
								Open profile
							</Button>
						</>
					)}
				</SettingsForm>
				{(scope === "organization" || selectedId) && (
					<ProfileEditor key={JSON.stringify(target)} target={target} />
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}
