import { Desktop, Moon, Sun } from "@phosphor-icons/react";
import {
	PERSONAL_AGENT_DEFAULTS,
	PERSONAL_DEFAULT_KEYS,
	type OsUserPreferences,
} from "@tedix/api-contract/schemas/user-settings";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { SettingsSection } from "@/components/kumo/page";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { RegionalSelect } from "@/components/regional-select";

const THEME_OPTIONS = [
	{
		value: "system",
		label: (
			<>
				<Desktop size={14} /> System
			</>
		),
	},
	{
		value: "light",
		label: (
			<>
				<Sun size={14} /> Light
			</>
		),
	},
	{
		value: "dark",
		label: (
			<>
				<Moon size={14} /> Dark
			</>
		),
	},
] as const;

const DENSITY_OPTIONS = [
	{ value: "comfortable", label: "Comfortable" },
	{ value: "compact", label: "Compact" },
] as const;

const MOTION_OPTIONS = [
	{ value: "system", label: "System" },
	{ value: "full", label: "Full" },
	{ value: "reduced", label: "Reduced" },
] as const;

const CONTRAST_OPTIONS = [
	{ value: "system", label: "System" },
	{ value: "high", label: "High" },
] as const;

/**
 * Regional options kept to a short, real list rather than the full ~800-zone
 * IANA database: the contract validates any canonical tag/zone, so this is a
 * convenience menu, not the boundary.
 */
const LOCALE_OPTIONS = [
	{ value: "en-US", label: "English (United States)" },
	{ value: "en-GB", label: "English (United Kingdom)" },
	{ value: "es-MX", label: "Español (México)" },
	{ value: "es-ES", label: "Español (España)" },
	{ value: "pt-BR", label: "Português (Brasil)" },
	{ value: "fr-FR", label: "Français (France)" },
	{ value: "de-DE", label: "Deutsch (Deutschland)" },
] as const;

const TIMEZONE_OPTIONS = [
	"America/Mexico_City",
	"America/New_York",
	"America/Chicago",
	"America/Denver",
	"America/Los_Angeles",
	"America/Sao_Paulo",
	"Europe/London",
	"Europe/Madrid",
	"Europe/Berlin",
	"Asia/Tokyo",
	"Asia/Singapore",
	"Australia/Sydney",
	"UTC",
].map((value) => ({
	value,
	label: value.split("/").at(-1)?.replaceAll("_", " ") ?? value,
}));

type PreferenceSectionProps = {
	draft: OsUserPreferences;
	onChange: (next: Partial<OsUserPreferences>) => void;
};

export function AgentDefaultsSection({
	draft,
	onChange,
}: PreferenceSectionProps) {
	const overrides = PERSONAL_DEFAULT_KEYS.filter(
		(key) => draft.autonomy?.[key],
	).length;
	return (
		<SettingsSection
			heading="Agent defaults"
			description="A chat choice or a stricter policy takes precedence."
		>
			<Collapsible defaultOpen={overrides > 0}>
				<CollapsibleDefaultTrigger>
					{overrides
						? `${overrides} custom ${overrides === 1 ? "setting" : "settings"}`
						: "Customize organization defaults for your account"}
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<SettingsRows>
						{PERSONAL_DEFAULT_KEYS.map((key) => {
							const { title, label, description } =
								PERSONAL_AGENT_DEFAULTS[key];
							return (
								<SettingsRow key={key} title={title} description={description}>
									<SegmentedControl
										ariaLabel={title}
										compact
										options={[
											{ value: "inherit", label: "Inherit" },
											{ value: "enabled", label },
										]}
										value={draft.autonomy?.[key] ? "enabled" : "inherit"}
										onValueChange={(choice) => {
											const autonomy = { ...draft.autonomy };
											if (choice === "enabled") autonomy[key] = true;
											else delete autonomy[key];
											onChange({
												autonomy: Object.keys(autonomy).length
													? autonomy
													: undefined,
											});
										}}
									/>
								</SettingsRow>
							);
						})}
					</SettingsRows>
				</CollapsibleDefaultContent>
			</Collapsible>
		</SettingsSection>
	);
}

export function DisplayPreferencesSection({
	draft,
	onChange,
}: PreferenceSectionProps) {
	return (
		<SettingsSection
			heading="Display"
			description="How Tedix looks and moves on your devices."
		>
			<SettingsRows>
				<SettingsRow
					title="Appearance"
					description="Follow your device or choose light or dark."
				>
					<SegmentedControl<OsUserPreferences["theme"]>
						ariaLabel="Appearance"
						compact
						onValueChange={(theme) => onChange({ theme })}
						options={THEME_OPTIONS}
						value={draft.theme}
					/>
				</SettingsRow>
				<SettingsRow
					title="Density"
					description="Choose how much space appears between items."
				>
					<SegmentedControl<OsUserPreferences["density"]>
						ariaLabel="Density"
						compact
						onValueChange={(density) => onChange({ density })}
						options={DENSITY_OPTIONS}
						value={draft.density}
					/>
				</SettingsRow>
				<SettingsRow
					title="Suggest next message"
					description="After a reply, an empty chat box offers one next message. Tab uses it."
				>
					<SegmentedControl
						ariaLabel="Suggest next message"
						compact
						options={[
							{ value: "on", label: "On" },
							{ value: "off", label: "Off" },
						]}
						value={draft.suggestNextMessage === false ? "off" : "on"}
						onValueChange={(choice) =>
							onChange({ suggestNextMessage: choice === "on" })
						}
					/>
				</SettingsRow>
				<SettingsRow
					title="Motion"
					description="System follows your device’s motion preference."
				>
					<SegmentedControl<OsUserPreferences["accessibility"]["motion"]>
						ariaLabel="Motion"
						compact
						onValueChange={(motion) =>
							onChange({ accessibility: { ...draft.accessibility, motion } })
						}
						options={MOTION_OPTIONS}
						value={draft.accessibility.motion}
					/>
				</SettingsRow>
				<SettingsRow
					title="Contrast"
					description="Make borders and secondary text easier to see."
				>
					<SegmentedControl<OsUserPreferences["accessibility"]["contrast"]>
						ariaLabel="Contrast"
						compact
						onValueChange={(contrast) =>
							onChange({ accessibility: { ...draft.accessibility, contrast } })
						}
						options={CONTRAST_OPTIONS}
						value={draft.accessibility.contrast}
					/>
				</SettingsRow>
			</SettingsRows>
		</SettingsSection>
	);
}

export function RegionalPreferencesSection({
	draft,
	onChange,
}: PreferenceSectionProps) {
	return (
		<SettingsSection
			heading="Language and region"
			description="How dates, times and numbers are written."
		>
			<SettingsRows>
				<SettingsRow
					title="Language"
					description="Used for month names and number formatting."
				>
					<RegionalSelect
						label="Language"
						value={draft.locale}
						options={LOCALE_OPTIONS}
						onValueChange={(locale) => onChange({ locale })}
					/>
				</SettingsRow>
				<SettingsRow
					title="Time zone"
					description="Controls how you see times in Tedix."
				>
					<RegionalSelect
						label="Time zone"
						value={draft.timezone}
						options={TIMEZONE_OPTIONS}
						onValueChange={(timezone) => onChange({ timezone })}
					/>
				</SettingsRow>
			</SettingsRows>
		</SettingsSection>
	);
}
