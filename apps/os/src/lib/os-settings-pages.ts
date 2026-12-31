import { germanCopy } from "@/shared/os-copy-de";
import { computer } from "@/lib/this-computer";
import { isLocalSession } from "@/lib/local-inference";

const device = computer === "Mac" ? "Mac" : "Computer";
export const ACCOUNT_SETTINGS_PATH = "/account/settings";

export const SETTINGS_PAGES = {
	preferences: {
		get label() {
			return germanCopy("Preferences", "Persönliche Einstellungen");
		},
		get description() {
			return germanCopy(
				"Manage your profile, appearance, language, time zone, and saved sign-ins.",
				"Verwalte dein Profil, die Darstellung, Sprache, Zeitzone und gespeicherte Anmeldungen.",
			);
		},
	},
	memory: {
		get label() {
			return germanCopy("What Tedix knows", "Was Tedix weiß");
		},
		get description() {
			return germanCopy(
				"See what Tedix remembers about you, and correct or delete it. Only you can open this page.",
				"Sieh nach, was Tedix sich über dich gemerkt hat, und korrigiere oder lösche es. Nur du kannst diese Seite öffnen.",
			);
		},
	},
	notifications: {
		get label() {
			return germanCopy("Notifications", "Benachrichtigungen");
		},
		get description() {
			return germanCopy(
				"Choose how Tedix notifies you in this browser or app.",
				"Lege fest, wie Tedix dich in diesem Browser oder in dieser App benachrichtigt.",
			);
		},
	},
	organizations: {
		get label() {
			return isLocalSession()
				? germanCopy("Cloud memberships", "Cloud-Mitgliedschaften")
				: germanCopy("Organizations", "Organisationen");
		},
		get description() {
			return isLocalSession()
				? germanCopy(
						"Manage memberships in Tedix Cloud.",
						"Verwalte Mitgliedschaften in Tedix Cloud.",
					)
				: germanCopy(
						"Manage your organization memberships and personal agent contributions.",
						"Verwalte deine Organisationsmitgliedschaften und die Beiträge deiner persönlichen Agenten.",
					);
		},
	},
	workspace: {
		get label() {
			return isLocalSession()
				? germanCopy("Overview", "Übersicht")
				: germanCopy("Organization overview", "Organisationsübersicht");
		},
		get description() {
			return isLocalSession()
				? germanCopy(
						`Review access and services for Tedix on this ${computer}.`,
						`Prüfe den Zugriff auf Tedix und seine Dienste auf diesem ${device}.`,
					)
				: germanCopy(
						"Review access and services for the current organization.",
						"Prüfe Zugriffsrechte und Dienste der aktuellen Organisation.",
					);
		},
	},
	routing: {
		get label() {
			return germanCopy("Routing", "Aufgabenverteilung");
		},
		get description() {
			return germanCopy(
				"Decide which agent handles each kind of task, and what to try when one is unavailable.",
				"Lege fest, welcher Agent welche Aufgaben übernimmt und was passiert, wenn er nicht verfügbar ist.",
			);
		},
	},
	models: {
		get label() {
			return germanCopy("Providers", "Anbieter");
		},
		get description() {
			return isLocalSession()
				? germanCopy(
						`Choose the model Tedix uses on this ${computer}.`,
						`Wähle das Modell, das Tedix auf diesem ${device} verwendet.`,
					)
				: germanCopy(
						"Choose models for your organization, manage agent access, and set monthly spending limits.",
						"Wähle Modelle für deine Organisation, verwalte den Zugriff für Agenten und lege monatliche Ausgabenlimits fest.",
					);
		},
	},
	"connected-agents": {
		get label() {
			return germanCopy("Connected agents", "Verbundene Agenten");
		},
		get description() {
			return isLocalSession()
				? germanCopy(
						`Review the agents and tools connected to Tedix on this ${computer}.`,
						`Prüfe, welche Agenten und Werkzeuge auf diesem ${device} mit Tedix verbunden sind.`,
					)
				: germanCopy(
						"Review the agents and tools that connect to this organization.",
						"Prüfe, welche Agenten und Werkzeuge mit dieser Organisation verbunden sind.",
					);
		},
	},
	"this-mac": {
		get label() {
			return germanCopy(`This ${computer}`, `Dieser ${device}`);
		},
		get description() {
			return germanCopy(
				`Manage Tedix access, tasks, startup, and updates on this ${computer}.`,
				`Verwalte Zugriff, Aufgaben, Autostart und Updates für Tedix auf diesem ${device}.`,
			);
		},
	},
	"coding-tools": {
		get label() {
			return germanCopy("Agents", "Agenten");
		},
		get description() {
			return germanCopy(
				`Connect agents on this ${computer} and choose which ones can take tasks.`,
				`Verbinde Agenten auf diesem ${device} und wähle, welche Aufgaben übernehmen dürfen.`,
			);
		},
	},
} as const;

export type SettingsPageId = keyof typeof SETTINGS_PAGES;

export function settingsPagePath(page: SettingsPageId) {
	return page === "preferences"
		? ACCOUNT_SETTINGS_PATH
		: (`${ACCOUNT_SETTINGS_PATH}/${page}` as const);
}

export function isSettingsPageId(value: string): value is SettingsPageId {
	return Object.hasOwn(SETTINGS_PAGES, value);
}

export function isDeviceSettingsPage(page: SettingsPageId) {
	return page === "this-mac" || page === "coding-tools";
}
