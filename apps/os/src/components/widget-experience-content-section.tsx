import { buildTranslate } from "@tedix/widget-i18n";
import {
	resolveWidgetCatalog,
	WIDGET_CATALOGS,
} from "@tedix/widget-i18n/catalogs";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Switch } from "@/components/kumo/switch";
import { Textarea } from "@/components/kumo/textarea";
import {
	localized,
	numberFieldValue,
} from "@/components/widget-experience-draft";
import {
	Choice,
	Group,
	type EditDraft,
} from "@/components/widget-experience-fields";
import { ExperienceStartersField } from "@/components/widget-experience-starters-section";
import { formatLanguageName } from "@/lib/format";
import { type TediWidgetConfig } from "@/lib/tedi-widget-config";

export function ExperienceContentSections({
	ids,
	draft,
	pending,
	edit,
	starters,
	onStartersChange,
	onLocaleChange,
}: {
	ids: string;
	draft: TediWidgetConfig;
	pending: boolean;
	edit: EditDraft;
	starters: string;
	onStartersChange(value: string): void;
	onLocaleChange(value: string): void;
}) {
	const locale = draft.locale ?? "en-US";
	const { key: translationKey, copy } = localized(draft);
	const setCopy = (
		key: "title" | "subtitle" | "welcomeHeading" | "welcomeBody",
		value: string,
	) => {
		const next = { ...copy };
		if (value) next[key] = value;
		else delete next[key];
		edit("translations", { ...draft.translations, [translationKey]: next });
	};
	const catalog = resolveWidgetCatalog(locale);
	const t = buildTranslate(copy, catalog.catalog);
	const languages: Array<[string, string]> = Object.keys(WIDGET_CATALOGS).map(
		(code) => [code, formatLanguageName(code)],
	);
	if (!languages.some(([code]) => code === locale))
		languages.push([locale, formatLanguageName(locale)]);
	const field = (
		key:
			| "title"
			| "product"
			| "subtitle"
			| "assistantLogoUrl"
			| "assistantLogoUrlDark"
			| "launcherIconUrl"
			| "launcherIconUrlDark",
		label: string,
	) => (
		<div className="grid gap-1" key={key}>
			<Label htmlFor={`${ids}-${key}`}>{label}</Label>
			<Input
				id={`${ids}-${key}`}
				aria-label={label}
				disabled={pending}
				value={
					(key === "title" || key === "subtitle" ? copy[key] : undefined) ??
					draft[key] ??
					""
				}
				onChange={(event) =>
					(key === "title" || key === "subtitle") && copy[key] !== undefined
						? setCopy(key, event.target.value)
						: edit(
								key,
								event.target.value ||
									(key.endsWith("Url") || key.endsWith("Dark")
										? undefined
										: ""),
							)
				}
			/>
		</div>
	);
	const color = (key: "accentColor" | "accentColorDark", label: string) => (
		<div className="grid gap-1">
			<Label htmlFor={`${ids}-${key}`}>{label}</Label>
			<div className="flex gap-2">
				<Input
					className="w-12"
					type="color"
					aria-label={`${label} picker`}
					disabled={pending}
					value={
						/^#[0-9a-f]{6}$/i.test(draft[key] ?? "") ? draft[key] : "#2557d6"
					}
					onChange={(event) => edit(key, event.target.value)}
				/>
				<Input
					id={`${ids}-${key}`}
					aria-label={label}
					disabled={pending}
					value={draft[key] ?? ""}
					onChange={(event) => edit(key, event.target.value || undefined)}
				/>
			</div>
		</div>
	);
	return (
		<>
			<Group title="Appearance">
				{field("title", "Assistant name")}
				{field("product", "Product name")}
				{field("subtitle", "Text below the assistant’s name")}
				{color("accentColor", "Brand color")}
				<Choice
					label="Theme"
					value={draft.themeMode ?? "host"}
					disabled={pending}
					options={[
						["host", "Match your application"],
						["system", "Match the visitor’s device"],
						["light", "Always light"],
						["dark", "Always dark"],
					]}
					onChange={(value) =>
						edit("themeMode", value as TediWidgetConfig["themeMode"])
					}
				/>
				<Choice
					label="Button position"
					value={draft.launcherPosition ?? "bottom-right"}
					disabled={pending}
					options={[
						["bottom-right", "Bottom right"],
						["bottom-left", "Bottom left"],
					]}
					onChange={(value) =>
						edit(
							"launcherPosition",
							value as TediWidgetConfig["launcherPosition"],
						)
					}
				/>
			</Group>
			<Collapsible>
				<CollapsibleDefaultTrigger>
					Advanced appearance
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<div className="grid items-start gap-4 pt-4 @min-[30rem]/widget-fields:grid-cols-2">
						{field("assistantLogoUrl", "Assistant logo URL")}
						{field("launcherIconUrl", "Chat button image URL")}
						{field("assistantLogoUrlDark", "Assistant logo URL · dark")}
						{field("launcherIconUrlDark", "Chat button image URL · dark")}
						{color("accentColorDark", "Dark brand color")}
						{(
							[
								["horizontalOffset", "Distance from side (px)", 22],
								["bottomOffset", "Distance from bottom (px)", 22],
								["zIndex", "Stacking order", 2147483000],
							] as const
						).map(([key, label, fallback]) => (
							<div key={key} className="grid gap-1">
								<Label htmlFor={`${ids}-${key}`}>{label}</Label>
								<Input
									id={`${ids}-${key}`}
									type="number"
									aria-label={label}
									disabled={pending}
									placeholder={String(fallback)}
									value={numberFieldValue(draft[key])}
									onChange={(event) => {
										const { value, validity } = event.currentTarget;
										if (validity.badInput) return;
										edit(key, value === "" ? undefined : Number(value));
									}}
								/>
							</div>
						))}
					</div>
				</CollapsibleDefaultContent>
			</Collapsible>
			<Group title="Welcome">
				<div className="grid gap-2">
					<Choice
						label="Default language"
						value={locale}
						disabled={pending}
						options={languages}
						onChange={onLocaleChange}
					/>
					<p className="font-normal text-kumo-subtle type-tedix-body">
						Your app or a visitor’s language may override this default. The
						preview uses this language.
					</p>
				</div>
				<div className="grid gap-1">
					<Label htmlFor={`${ids}-welcomeHeading`}>Welcome heading</Label>
					<Input
						id={`${ids}-welcomeHeading`}
						aria-label="Welcome heading"
						disabled={pending}
						value={copy.welcomeHeading ?? ""}
						placeholder={t("how_can_i_help_you_in", {
							product: draft.product,
						})}
						onChange={(event) => setCopy("welcomeHeading", event.target.value)}
					/>
				</div>
				<div className="col-span-full grid gap-1">
					<Label htmlFor={`${ids}-welcomeBody`}>Welcome message</Label>
					<Textarea
						id={`${ids}-welcomeBody`}
						aria-label="Welcome message"
						disabled={pending}
						value={copy.welcomeBody ?? ""}
						placeholder={t("i_m_connected_to_your_workspace", {
							product: draft.product,
						})}
						onChange={(event) => setCopy("welcomeBody", event.target.value)}
					/>
				</div>
				<ExperienceStartersField
					id={`${ids}-starters`}
					value={starters}
					disabled={pending}
					onChange={onStartersChange}
				/>
			</Group>
			<Group title="Behavior">
				<Choice
					label="When opened"
					value={draft.startMode ?? "home"}
					disabled={pending}
					options={[
						["home", "Show welcome screen"],
						["conversation", "Go straight to conversation"],
					]}
					onChange={(value) =>
						edit("startMode", value as TediWidgetConfig["startMode"])
					}
				/>
				<Choice
					label="Chat button"
					value={draft.launcherMode ?? "default"}
					disabled={pending}
					options={[
						["default", "Show chat button"],
						["host", "Use your application’s button"],
						["hidden", "Hide chat button"],
					]}
					onChange={(value) =>
						edit("launcherMode", value as TediWidgetConfig["launcherMode"])
					}
				/>
				{(
					[
						["welcome", "Show welcome message"],
						["recent", "Show recent conversations"],
					] as const
				).map(([module, label]) => (
					<div key={module} className="flex items-center justify-between gap-2">
						<span>{label}</span>
						<Switch
							aria-label={label}
							disabled={pending || draft.startMode === "conversation"}
							checked={(draft.homeModules ?? ["welcome", "recent"]).includes(
								module,
							)}
							onCheckedChange={(checked) =>
								edit(
									"homeModules",
									(["welcome", "recent"] as const).filter((item) =>
										item === module
											? checked
											: (draft.homeModules ?? ["welcome", "recent"]).includes(
													item,
												),
									),
								)
							}
						/>
					</div>
				))}
			</Group>
		</>
	);
}
