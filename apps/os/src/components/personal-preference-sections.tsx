import { germanCopy } from "@/shared/os-copy-de";
import {
	CircleHalf,
	Desktop,
	Moon,
	Sparkle,
	Sun,
	WaveSine,
} from "@phosphor-icons/react";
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
import { Radio } from "@/components/kumo/radio";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Switch } from "@/components/kumo/switch";
import { RegionalSelect } from "@/components/regional-select";
import { formatNumber } from "@/lib/format";
import { formatDateTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import { DEFAULT_OS_LOCALE } from "@/shared/os-locale";

const THEME_OPTIONS = [
	{
		value: "system",
		label: "System",
		icon: Desktop,
	},
	{
		value: "light",
		get label() {
			return germanCopy("Light", "Hell");
		},
		icon: Sun,
	},
	{
		value: "dark",
		get label() {
			return germanCopy("Dark", "Dunkel");
		},
		icon: Moon,
	},
] as const;

const DENSITY_OPTIONS = [
	{
		value: "comfortable",
		get label() {
			return germanCopy("Comfortable", "Geräumig");
		},
	},
	{
		value: "compact",
		get label() {
			return germanCopy("Compact", "Kompakt");
		},
	},
] as const;

const MOTION_OPTIONS = [
	{
		value: "system",
		label: "System",
	},
	{
		value: "full",
		get label() {
			return germanCopy("Full", "Voll");
		},
	},
	{
		value: "reduced",
		get label() {
			return germanCopy("Reduced", "Reduziert");
		},
	},
] as const;

const CONTRAST_OPTIONS = [
	{
		value: "system",
		label: "System",
	},
	{
		value: "high",
		get label() {
			return germanCopy("High", "Hoch");
		},
	},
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

const PREVIEW_CHOICE =
	"min-w-0 rounded-xl p-1 gap-0 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-kumo-focus has-data-checked:border-kumo-brand [&>[role=radio]]:absolute [&>[role=radio]]:end-2 [&>[role=radio]]:top-2";

function AppearancePreview({ mode }: { mode: "light" | "dark" }) {
	return (
		<span
			data-mode={mode}
			className="grid h-16 grid-cols-[1fr_3fr] overflow-hidden rounded-lg border-(--input) border bg-(--background) [grid-area:1/1]"
		>
			<span className="grid content-start gap-1.5 border-e border-(--border) bg-(--background-base) p-1.5">
				<span className="h-2 w-2 rounded-sm bg-(--primary)" />
				<span className="h-1 rounded-full bg-(--input)" />
				<span className="h-1 w-2/3 rounded-full bg-(--input)" />
			</span>
			<span className="grid content-center gap-1.5 px-1.5">
				<span className="h-1 w-1/3 rounded-full bg-(--muted-foreground)" />
				<span className="grid gap-1 rounded-md border border-(--border) bg-(--card) p-1.5">
					<span className="h-1 w-2/3 rounded-full bg-(--input)" />
					<span className="h-1 w-1/2 rounded-full bg-(--input)" />
				</span>
			</span>
		</span>
	);
}

const REGION_EXAMPLE_DATE = "2026-08-18T16:30:00Z";

export function AgentDefaultsSection({
	draft,
	onChange,
}: PreferenceSectionProps) {
	const overrides = PERSONAL_DEFAULT_KEYS.filter(
		(key) => draft.autonomy?.[key],
	).length;
	return (
		<SettingsSection
			heading={germanCopy(
				"Agent defaults",
				"Standardeinstellungen für Agenten",
			)}
			description={germanCopy(
				"A chat choice or a stricter policy takes precedence.",
				"Eine Auswahl im Chat oder eine strengere Richtlinie hat Vorrang.",
			)}
		>
			<Collapsible defaultOpen={overrides > 0}>
				<CollapsibleDefaultTrigger>
					{overrides
						? `${overrides} custom ${overrides === 1 ? "setting" : "settings"}`
						: germanCopy(
								"Customize organization defaults for your account",
								"Passe die Voreinstellungen deiner Organisation für dein Konto an",
							)}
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
											{
												value: "inherit",
												label: germanCopy("Inherit", "Übernehmen"),
											},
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
			heading={germanCopy("Display", "Darstellung")}
			description={germanCopy(
				"How Tedix looks and moves on your devices.",
				"Passe Aussehen und Animationen von Tedix auf deinen Geräten an.",
			)}
		>
			<div className="grid min-w-0 gap-4">
				<Radio.Group<OsUserPreferences["theme"]>
					className="min-w-0 gap-2 [&>[data-kumo-part=items]]:grid [&>[data-kumo-part=items]]:grid-cols-3"
					onValueChange={(theme) => onChange({ theme })}
					value={draft.theme}
				>
					<Radio.Legend className="type-tedix-body">
						{germanCopy("Appearance", "Erscheinungsbild")}
					</Radio.Legend>
					{THEME_OPTIONS.map(({ value, label, icon: Icon }) => (
						<Radio.Item
							key={value}
							appearance="card"
							className={PREVIEW_CHOICE}
							value={value}
							label={
								<>
									<span aria-hidden="true" className="grid rounded-lg">
										{value === "system" ? (
											<>
												<AppearancePreview mode="light" />
												<span className="grid [clip-path:inset(0_0_0_50%)] [grid-area:1/1]">
													<AppearancePreview mode="dark" />
												</span>
											</>
										) : (
											<AppearancePreview mode={value} />
										)}
									</span>
									<span className="flex min-h-8 items-center justify-center gap-1.5 type-tedix-label">
										<Icon size={14} aria-hidden="true" />
										{label}
									</span>
								</>
							}
						/>
					))}
				</Radio.Group>
				<Radio.Group<OsUserPreferences["density"]>
					className="min-w-0 gap-2 [&>[data-kumo-part=items]]:grid [&>[data-kumo-part=items]]:grid-cols-2"
					onValueChange={(density) => onChange({ density })}
					value={draft.density}
				>
					<Radio.Legend className="type-tedix-body">
						{germanCopy("Density", "Anzeigedichte")}
					</Radio.Legend>
					{DENSITY_OPTIONS.map(({ value, label }) => (
						<Radio.Item
							key={value}
							appearance="card"
							className={PREVIEW_CHOICE}
							value={value}
							label={
								<>
									<span
										aria-hidden="true"
										className={cn(
											"grid h-16 content-center rounded-lg bg-kumo-recessed px-5",
											value === "comfortable"
												? "gap-[calc(var(--spacing-tedix-section)/4)]"
												: "gap-[calc(var(--spacing-tedix-section-compact)/4)]",
										)}
									>
										{["w-3/5", "w-1/2", "w-2/3"].map((width) => (
											<span
												key={width}
												className="flex h-3 items-center rounded-sm border bg-kumo-base px-2"
											>
												<span
													className={cn(
														"h-1 rounded-full bg-kumo-interact",
														width,
													)}
												/>
											</span>
										))}
									</span>
									<span className="flex min-h-8 items-center justify-center type-tedix-label">
										{label}
									</span>
								</>
							}
						/>
					))}
				</Radio.Group>
			</div>
			<SettingsRows>
				<SettingsRow
					icon={<Sparkle size={18} aria-hidden="true" />}
					title={germanCopy(
						"Suggest next message",
						"Nächste Nachricht vorschlagen",
					)}
					description={germanCopy(
						"After a reply, press Tab to use the suggestion.",
						"Drücke nach einer Antwort die Tabulatortaste, um den Vorschlag zu übernehmen.",
					)}
				>
					<Switch
						aria-label={germanCopy(
							"Suggest next message",
							"Nächste Nachricht vorschlagen",
						)}
						checked={draft.suggestNextMessage !== false}
						onCheckedChange={(suggestNextMessage) =>
							onChange({ suggestNextMessage })
						}
					/>
				</SettingsRow>
				<SettingsRow
					icon={<WaveSine size={18} aria-hidden="true" />}
					title={germanCopy("Motion", "Animationen")}
					description={germanCopy(
						"System follows your device.",
						"„System“ verwendet die Einstellungen deines Geräts.",
					)}
				>
					<SegmentedControl<OsUserPreferences["accessibility"]["motion"]>
						ariaLabel={germanCopy("Motion", "Animationen")}
						compact
						onValueChange={(motion) =>
							onChange({ accessibility: { ...draft.accessibility, motion } })
						}
						options={MOTION_OPTIONS}
						value={draft.accessibility.motion}
					/>
				</SettingsRow>
				<SettingsRow
					icon={<CircleHalf size={18} aria-hidden="true" />}
					title={germanCopy("Contrast", "Kontrast")}
					description={germanCopy(
						"High makes borders and text clearer.",
						"„Hoch“ macht Rahmen und Text deutlicher.",
					)}
				>
					<SegmentedControl<OsUserPreferences["accessibility"]["contrast"]>
						ariaLabel={germanCopy("Contrast", "Kontrast")}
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
	const locale = draft.locale ?? DEFAULT_OS_LOCALE;
	const timeZone = draft.timezone ?? undefined;
	const examples = [
		{
			label: germanCopy("Date", "Datum"),
			value: formatDateTime(
				REGION_EXAMPLE_DATE,
				{ year: "numeric", month: "short", day: "numeric", timeZone },
				locale,
			),
		},
		{
			label: germanCopy("Time", "Uhrzeit"),
			value: formatDateTime(
				REGION_EXAMPLE_DATE,
				{ timeStyle: "short", timeZone },
				locale,
			),
		},
		{
			label: germanCopy("Number", "Zahl"),
			value: formatNumber(12345.67, undefined, locale),
		},
	];
	return (
		<SettingsSection
			heading={germanCopy("Language and region", "Sprache und Region")}
			description={germanCopy(
				"Choose how dates, times and numbers appear. Supported languages also translate parts of the interface.",
				"Lege fest, wie Datum, Uhrzeit und Zahlen angezeigt werden. Deutsch ist auch für Teile der Oberfläche verfügbar.",
			)}
		>
			<SettingsRows>
				<SettingsRow title={germanCopy("Format language", "Sprache")}>
					<RegionalSelect
						label={germanCopy("Format language", "Sprache")}
						defaultLabel={germanCopy(
							"Tedix default (English – US)",
							"Tedix-Standard (Englisch – USA)",
						)}
						value={draft.locale}
						options={LOCALE_OPTIONS}
						onValueChange={(locale) => onChange({ locale })}
					/>
				</SettingsRow>
				<SettingsRow title={germanCopy("Time zone", "Zeitzone")}>
					<RegionalSelect
						label={germanCopy("Time zone", "Zeitzone")}
						value={draft.timezone}
						options={TIMEZONE_OPTIONS}
						onValueChange={(timezone) => onChange({ timezone })}
					/>
				</SettingsRow>
			</SettingsRows>
			<div className="grid gap-2 rounded-xl border bg-kumo-recessed px-4 py-3">
				<h3 className="font-medium text-kumo-default type-tedix-label">
					{germanCopy("Format preview", "Formatvorschau")}
				</h3>
				<dl
					aria-live="polite"
					aria-atomic="true"
					className="grid grid-cols-3 gap-2"
				>
					{examples.map(({ label, value }) => (
						<div key={label} className="min-w-0">
							<dt className="text-kumo-subtle type-tedix-caption">{label}</dt>
							<dd className="mt-1 wrap-anywhere text-kumo-default type-tedix-body tabular-nums">
								{value}
							</dd>
						</div>
					))}
				</dl>
			</div>
		</SettingsSection>
	);
}
