import { germanCopy } from "@/shared/os-copy-de";
import type { WorkItemKind } from "@tedix/api-contract/schemas/work-item-fields";
import { ATTENTION_COPY } from "@tedix/api-contract/utils/attention-copy";

export const WORK_COPY = {
	workHome: {
		get feed() {
			return germanCopy("Activity", "Aktivität");
		},
		get deck() {
			return germanCopy("Decisions", "Entscheidungen");
		},
		get decide() {
			return germanCopy("Decide", "Entscheiden");
		},
		get views() {
			return germanCopy("Work", "Aufgaben");
		},
		moreViews: "More views",
		more: "More",
		apps: "Apps",
		back: "Back to Activity",
		loading: "Loading your Work apps…",
		unavailable: "Your Work apps could not be loaded.",
		missing: "This app is not available in your workspaces.",
		workspaces: "Open workspaces",
		get retry() {
			return germanCopy("Try again", "Erneut versuchen");
		},
		partial: "Some workspace apps could not be loaded.",
		moreApps: "All workspace apps",
		now: "Now",
		needsToday: (n: number) =>
			`${n} ${n === 1 ? "choice here needs" : "choices here need"} you today`,
		working: (names: string) => `Working now: ${names}`,
		noSessions: "No sessions reporting work",
		activityUnavailable: "Current activity is unavailable",
		nextDeadline: "Next known deadline",
		noDeadline: "No upcoming deadline in these updates",
		countUnavailable: "Count unavailable",
		loadedCount: "Choices in Decisions now; more may be waiting",
		approvalAskers: {
			user: "A teammate",
			tedi: "A tedi",
			external_agent: "An agent",
			team: "A team",
			system: "Tedix",
		} as Record<string, string>,
		openWork: "Open Work record",
		approvalLabels: {
			get what() {
				return germanCopy("What", "Was");
			},
			whyNow: "Why now",
			ifApproved: "If you approve",
			ifRejected: "If you reject",
			suggests: "Tedix suggests",
		},
		get approvalTechnicalDetails() {
			return germanCopy("Technical details", "Technische Details");
		},
		decisionReason: "Your reason (required)",
		reasonWhy:
			"It is saved with your decision, so the requester and anyone who checks this approval later can see why.",
		reasonRequired: "Write a short reason for this decision.",
		get approve() {
			return germanCopy("Approve", "Genehmigen");
		},
		reject: "Reject",
		approvalConfirmation: "Approve with the reason you wrote?",
	},
	portfolio: {
		defaults: [
			{
				key: "projects",
				get label() {
					return germanCopy("Projects", "Projekte");
				},
			},
			{ key: "programs", label: "Programs" },
			{ key: "prospects", label: "Prospects" },
			{ key: "applications", label: "Applications" },
			{ key: "communities", label: "Communities" },
			{ key: "other", label: "Other" },
		],
	},
	work: {
		objective: "Goal",
		get objectives() {
			return germanCopy("Goals", "Ziele");
		},
		status: "Status",
		get owner() {
			return germanCopy("Owner", "Zuständig");
		},
		get searchTitle() {
			return germanCopy("Title contains", "Titel enthält");
		},
		get searchTitlePlaceholder() {
			return germanCopy("Search by title", "Nach Titel suchen");
		},
		get noMatch() {
			return germanCopy("No tasks match", "Keine passenden Aufgaben");
		},
		get unassigned() {
			return germanCopy(ATTENTION_COPY.unassigned, "Nicht zugewiesen");
		},
		get ownerUnavailable() {
			return germanCopy(
				"Owner name unavailable",
				"Name der zuständigen Person nicht verfügbar",
			);
		},
		get proposed() {
			return germanCopy("Proposed", "Vorgeschlagen");
		},
		dispositions: {
			get proposed() {
				return germanCopy("Proposed", "Vorgeschlagen");
			},
			get accepted() {
				return germanCopy("Accepted", "Angenommen");
			},
			get completed() {
				return germanCopy("Completed", "Abgeschlossen");
			},
			get cancelled() {
				return germanCopy("Cancelled", "Abgebrochen");
			},
		},
		get accept() {
			return germanCopy("Accept", "Annehmen");
		},
		get accepting() {
			return germanCopy("Accepting…", "Wird angenommen …");
		},
		get acceptSaved() {
			return germanCopy("Task accepted.", "Aufgabe angenommen.");
		},
		get acceptError() {
			return germanCopy(
				"Could not accept this task. Please try again.",
				"Die Aufgabe konnte nicht angenommen werden. Versuche es erneut.",
			);
		},
		acceptWaiting:
			"No connection. Not accepted yet: this happens when you are back online. Keep Tedix open until then.",
		get complete() {
			return germanCopy("Mark complete", "Als abgeschlossen markieren");
		},
		get completeTitle() {
			return germanCopy(
				"Mark this task complete?",
				"Diese Aufgabe als abgeschlossen markieren?",
			);
		},
		get completeDescription() {
			return germanCopy(
				"The task will move out of open work.",
				"Die Aufgabe erscheint danach nicht mehr unter den offenen Aufgaben.",
			);
		},
		get completing() {
			return germanCopy("Marking complete…", "Wird abgeschlossen …");
		},
		get completeQueued() {
			return germanCopy(
				"Completion saved on this device. Waiting to finish online. You can close this tab and reopen the task later.",
				"Der Abschluss wurde auf diesem Gerät gespeichert und wartet auf eine Verbindung. Du kannst diesen Tab schließen und die Aufgabe später erneut öffnen.",
			);
		},
		get completeWaiting() {
			return germanCopy(
				"No connection. This task is still open. Keep Tedix open to finish it when you're back online.",
				"Keine Verbindung. Diese Aufgabe ist noch offen. Lass Tedix geöffnet, damit sie abgeschlossen wird, sobald du wieder online bist.",
			);
		},
		get completeSaved() {
			return germanCopy("Task completed.", "Aufgabe abgeschlossen.");
		},
		ready: ATTENTION_COPY.readyToPickUp,
		inProgress: (who = germanCopy("an agent", "ein Agent")) =>
			germanCopy(
				`In progress: ${who} is working on it now. No action needed.`,
				`In Bearbeitung: ${who} arbeitet gerade daran. Du musst nichts tun.`,
			),
		get waitingNextStep() {
			return germanCopy(
				"Waiting for the next step",
				"Wartet auf den nächsten Schritt",
			);
		},
		get needsExecutor() {
			return germanCopy(
				"Choose who should do this task",
				"Wähle, wer diese Aufgabe übernehmen soll",
			);
		},
		get queuedForRunner() {
			return germanCopy("Queued for a computer", "Wartet auf einen Computer");
		},
		get needsApproval() {
			return germanCopy(
				"Accepted · waiting for approval before it can run",
				"Angenommen · Ausführung wartet auf Freigabe",
			);
		},
		get openApprovals() {
			return germanCopy("Open approvals", "Freigaben öffnen");
		},
		get atAGlance() {
			return germanCopy("At a glance", "Auf einen Blick");
		},
		relations: {
			get title() {
				return germanCopy("Related tasks", "Verwandte Aufgaben");
			},
			parent: "Part of",
			subTasks: "Sub-tasks",
			blockers: "Waiting for",
			loadFailed: "Related tasks could not be loaded",
			related: "Related to",
			removeLink: "Remove",
			parentPicker: "Part of task",
			setParent: "Set parent",
			clearParent: "Clear parent",
			linkKind: "Kind of link",
			linkPicker: "Linked task",
			requiresVerification: "Check the result before continuing",
			addLink: "Add link",
		},
		get due() {
			return germanCopy("Due", "Fällig");
		},
		get noDue() {
			return germanCopy("No due date", "Kein Fälligkeitsdatum");
		},
		get nextStep() {
			return germanCopy("Next step", "Nächster Schritt");
		},
		get reminders() {
			return germanCopy("Reminders", "Erinnerungen");
		},
		get noReminders() {
			return germanCopy("No reminders", "Keine Erinnerungen");
		},
		get reminder() {
			return germanCopy("Reminder", "Erinnerung");
		},
		get project() {
			return germanCopy("Project", "Projekt");
		},
		get noProject() {
			return germanCopy("No project", "Kein Projekt");
		},
		get workspace() {
			return germanCopy("Workspace", "Arbeitsbereich");
		},
		get noWorkspace() {
			return germanCopy("No workspace", "Kein Arbeitsbereich");
		},
		get workspaceLoading() {
			return germanCopy("Loading workspace…", "Arbeitsbereich wird geladen …");
		},
		get workspaceUnavailable() {
			return germanCopy(
				"Workspace unavailable",
				"Arbeitsbereich nicht verfügbar",
			);
		},
		get description() {
			return germanCopy("What needs to happen", "Was zu tun ist");
		},
		get activity() {
			return germanCopy("Updates", "Aktualisierungen");
		},
		get activityDescription() {
			return germanCopy(
				"Progress and questions from people and tedis.",
				"Fortschritte und Fragen von Menschen und Tedis.",
			);
		},
		get emptyActivity() {
			return germanCopy("No updates yet.", "Noch keine Aktualisierungen.");
		},
		get technicalDetails() {
			return germanCopy("Technical details", "Technische Details");
		},
		get copyLink() {
			return germanCopy("Copy link", "Link kopieren");
		},
		checklistError: "Could not save this checkbox. Please try again.",
		checked: (task: string) => `Completed: ${task}`,
		unchecked: (task: string) => `Reopened: ${task}`,
		get nothingProduced() {
			return germanCopy("Nothing produced yet", "Noch keine Ergebnisse");
		},
		kinds: {
			get coding() {
				return germanCopy("Software change", "Softwareänderung");
			},
			get research() {
				return germanCopy("Research task", "Rechercheaufgabe");
			},
			get operations() {
				return germanCopy("Operations task", "Betriebsaufgabe");
			},
			get communication() {
				return germanCopy("Chat and follow-up", "Chat und Nachbereitung");
			},
			get outbound() {
				return germanCopy(
					"Outreach and follow-up",
					"Kontaktaufnahme und Nachbereitung",
				);
			},
			get browser() {
				return germanCopy("Web task", "Webaufgabe");
			},
			get design() {
				return germanCopy("Design task", "Designaufgabe");
			},
			get document() {
				return germanCopy("Document to prepare", "Dokument vorbereiten");
			},
			get finance() {
				return germanCopy("Finance task", "Finanzaufgabe");
			},
			get incident() {
				return germanCopy("Problem to resolve", "Problem beheben");
			},
			get legal() {
				return germanCopy("Legal task", "Rechtsaufgabe");
			},
			get stewardship() {
				return germanCopy("Care and maintenance", "Pflege und Wartung");
			},
			get other() {
				return germanCopy("Task", "Aufgabe");
			},
		} satisfies Record<WorkItemKind, string>,
	},
} as const;
