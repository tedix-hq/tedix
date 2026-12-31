import { germanCopy, isGermanOsLocale } from "@/shared/os-copy-de";
import { SPANISH_NAVIGATION_DESCRIPTIONS } from "@/shared/os-copy-es-navigation";
import { readOsLocale as osLocale } from "@/shared/os-locale";

const GERMAN_NAVIGATION_DESCRIPTIONS = {
	work: "Prüfe, was auf dich wartet, und behalte deine Aufgaben im Blick.",
	chat: "Sprich mit deinen Tedis und lies ihre Antworten.",
	workspaces: "Halte Aufgaben, Dokumente und Apps an einem Ort zusammen.",
	blueprints: "Wiederverwendbare Vorlagen für deine Arbeitsbereiche.",
	outputs: "Finde deine Dokumente, Tabellen, Präsentationen und Apps.",
	team: "Verwalte die Personen und Tedis in deinem Team.",
	skills:
		"Wähle Anweisungen und Aufgaben, die Tedix für dich wiederholen kann.",
	sites: "Erstelle und verwalte deine Websites.",
	gateways: "Apps und Werkzeuge, die Tedix für dich verwenden kann.",
	brain: "Sieh nach, was Tedix sich merkt und lernt.",
	audit: "Sieh nach, was passiert ist und wer etwas geändert hat.",
	widget: "Füge deiner Website einen Chatassistenten hinzu.",
	compute: "Prüfe deine Nutzung, Ausgaben und deinen Tarif.",
	install:
		"Lass Tedix mit den Programmieragenten auf diesem Computer arbeiten.",
	computers: "Sieh nach, was deine Agenten auf den einzelnen Computern tun.",
} satisfies Record<keyof typeof SPANISH_NAVIGATION_DESCRIPTIONS, string>;

export function navigationDescription(
	id: keyof typeof SPANISH_NAVIGATION_DESCRIPTIONS,
	english: string,
): string {
	if (isGermanOsLocale()) return GERMAN_NAVIGATION_DESCRIPTIONS[id];
	return osLocale().startsWith("es")
		? SPANISH_NAVIGATION_DESCRIPTIONS[id]
		: english;
}

export const NAVIGATION_COPY = {
	navigation: {
		get home() {
			return germanCopy("Home", "Startseite");
		},
		get inbox() {
			return germanCopy("Inbox", "Posteingang");
		},
		get work() {
			return germanCopy("Work", "Aufgaben");
		},
		chat: "Chat",
		get workspaces() {
			return germanCopy("Workspaces", "Arbeitsbereiche");
		},
		get outputs() {
			return germanCopy("Files", "Dateien");
		},
		team: "Team",
		skills: "Skills",
		gateways: "Apps",
		get connections() {
			return germanCopy("Connections", "Verbindungen");
		},
		get computers() {
			return germanCopy("Computers", "Computer");
		},
		get sites() {
			return germanCopy("Sites", "Websites");
		},
		get brain() {
			return germanCopy("Brain", "Gedächtnis");
		},
		get blueprints() {
			return germanCopy("Templates", "Vorlagen");
		},
		get widget() {
			return germanCopy("Website chat", "Website-Chat");
		},
		get audit() {
			return germanCopy("Activity log", "Aktivitätsprotokoll");
		},
		get compute() {
			return germanCopy("Usage & billing", "Nutzung und Abrechnung");
		},
		get install() {
			return germanCopy("Set up this computer", "Diesen Computer einrichten");
		},
		get settings() {
			return germanCopy("Settings", "Einstellungen");
		},
		get usage() {
			return germanCopy("Usage", "Nutzung");
		},
		get billing() {
			return germanCopy("Billing", "Abrechnung");
		},
		get personalSettings() {
			return germanCopy("Personal settings", "Persönliche Einstellungen");
		},
		get signOut() {
			return germanCopy("Sign out", "Abmelden");
		},
	},
	navigationGroups: {
		get work() {
			return germanCopy("Your work", "Deine Arbeit");
		},
		team: "Team",
		get connect() {
			return germanCopy("Connect", "Verbinden");
		},
		get manage() {
			return germanCopy("Manage", "Verwalten");
		},
	},
	routePending: {
		get loading() {
			return germanCopy("Loading Tedix OS…", "Tedix OS wird geladen …");
		},
	},
	sampleData: {
		get label() {
			return germanCopy("Sample data", "Beispieldaten");
		},
		get description() {
			return germanCopy(
				"Fictional company for trials and demos. Sending and scheduling are switched off.",
				"Fiktives Unternehmen zum Ausprobieren. Senden und Planen sind deaktiviert.",
			);
		},
	},
} as const;
