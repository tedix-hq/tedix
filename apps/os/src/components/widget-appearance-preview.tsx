import { useState, type CSSProperties } from "react";
import { buildTranslate } from "@tedix/widget-i18n";
import { resolveWidgetCatalog } from "@tedix/widget-i18n/catalogs";
import { Button } from "@/components/kumo/button";
import { localized } from "@/components/widget-experience-draft";
import { formatLanguageName } from "@/lib/format";
import { type TediWidgetConfig } from "@/lib/tedi-widget-config";

export function WidgetAppearancePreview({
	config,
}: {
	config: TediWidgetConfig;
}) {
	const [dark, setDark] = useState(false);
	const locale = config.locale ?? "en-US";
	const resolved = resolveWidgetCatalog(locale);
	const translation = localized(config).copy;
	const t = buildTranslate(translation, resolved.catalog);
	const accent =
		(dark
			? (config.accentColorDark ?? config.accentColor)
			: config.accentColor) ?? "#2557d6";
	const logo = dark
		? (config.assistantLogoUrlDark ?? config.assistantLogoUrl)
		: config.assistantLogoUrl;
	const launcher = dark
		? (config.launcherIconUrlDark ?? config.launcherIconUrl)
		: config.launcherIconUrl;
	const modules = config.homeModules ?? ["welcome", "recent"];
	const configuredQuestions =
		translation.conversationStarters ?? config.conversationStarters;
	const previewQuestions = configuredQuestions.length
		? configuredQuestions
		: [
				t("starter_attention"),
				t("starter_recent_activity"),
				t("starter_explain_page"),
			];
	return (
		<section aria-label="Preview" className="grid gap-3">
			<div className="flex items-center justify-between">
				<strong>Preview</strong>
				<Button
					size="sm"
					variant="secondary"
					onClick={() => setDark((value) => !value)}
				>
					{dark ? "Show light" : "Show dark"}
				</Button>
			</div>
			<p className="font-normal text-kumo-subtle type-tedix-label">
				{formatLanguageName(locale)} · {dark ? "Dark" : "Light"}. Example
				content; this preview does not start a chat.
			</p>
			<div
				data-theme="tedix"
				data-mode={dark ? "dark" : "light"}
				style={
					{
						colorScheme: dark ? "dark" : "light",
						// Kumo leaves inherit already-resolved colors from the OS root. Restate
						// the preview's leaves locally, as the fixed-light editor surfaces do.
						"--color-kumo-base": dark ? "#242424" : "#ffffff",
						"--color-kumo-tint": dark ? "#202020" : "#fafafa",
						"--text-color-kumo-default": dark ? "#f4f4f5" : "#18181b",
						"--text-color-kumo-subtle": dark ? "#a1a1aa" : "#71717a",
						"--color-kumo-line": dark
							? "rgba(255,255,255,.11)"
							: "rgba(24,24,27,.12)",
					} as CSSProperties
				}
				className="relative overflow-hidden rounded-xl border border-kumo-line bg-kumo-tint p-3 pb-20 text-kumo-default"
			>
				<div className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base shadow-tedix-raised">
					<header className="flex items-center gap-3 border-b border-kumo-line p-3">
						{logo ? (
							<img
								src={logo}
								alt="Assistant logo"
								loading="lazy"
								className="size-9 object-contain"
							/>
						) : (
							<span style={{ color: accent }}>T</span>
						)}
						<div>
							<strong>{translation.title ?? config.title}</strong>
							<p className="font-normal text-kumo-subtle type-tedix-label">
								{translation.subtitle ?? config.subtitle}
							</p>
						</div>
					</header>
					<div className="grid min-h-40 gap-3 p-4">
						{config.startMode !== "conversation" ? (
							<>
								{modules.includes("welcome") && (
									<div>
										<h4 className="font-semibold">
											{translation.welcomeHeading ??
												t("how_can_i_help_you_in", { product: config.product })}
										</h4>
										<p className="mt-1 font-normal text-kumo-subtle type-tedix-body">
											{translation.welcomeBody ??
												t("i_m_connected_to_your_workspace", {
													product: config.product,
												})}
										</p>
									</div>
								)}
								{previewQuestions.map((question, index) => (
									<div
										key={index}
										className="rounded-lg border border-kumo-line px-3 py-2 type-tedix-body"
									>
										{question}
									</div>
								))}
								{modules.includes("recent") && (
									<div className="font-normal text-kumo-subtle type-tedix-label">
										{t("recent_chats")}
										<span className="block">Example conversation history</span>
									</div>
								)}
							</>
						) : (
							<p className="font-normal text-kumo-subtle type-tedix-body">
								{t("new_conversation")}
							</p>
						)}
					</div>
					<div className="m-3 rounded-full border border-kumo-line px-3 py-2 font-normal text-kumo-subtle type-tedix-body">
						{t("ask", { assistant: translation.title ?? config.title })}
					</div>
				</div>
				{(config.launcherMode ?? "default") === "default" && (
					<div
						aria-label="Preview launcher"
						className={`absolute bottom-3 grid size-12 place-items-center rounded-full text-white ${config.launcherPosition === "bottom-left" ? "left-3" : "right-3"}`}
						style={{ background: accent }}
					>
						{launcher ? (
							<img
								src={launcher}
								alt="Launcher icon"
								loading="lazy"
								className="size-8 object-contain"
							/>
						) : (
							"T"
						)}
					</div>
				)}
				{config.launcherMode === "host" && (
					<p className="mt-3 font-normal text-kumo-subtle type-tedix-label">
						Opened by your application’s button
					</p>
				)}
			</div>
		</section>
	);
}
