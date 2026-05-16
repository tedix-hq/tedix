type Widen<T> = T extends string
	? string
	: T extends number
		? number
		: T extends boolean
			? boolean
			: T extends readonly (infer U)[]
				? Widen<U>[]
				: T extends object
					? { [K in keyof T]: Widen<T[K]> }
					: T;

export const defaultLocale = "en" as const;

export const supportedLocales = {
	en: "English",
	de: "Deutsch",
	es: "Español",
} as const;

export type Locale = keyof typeof supportedLocales;

export const supportedLocaleCodes = Object.keys(supportedLocales) as Locale[];

const englishContent = {
	meta: {
		title: "Tedix — AI That Learns Your Business",
		description:
			"Automate your company with the power of AI. Give each teammate an AI assistant that learns your business, automates workflows, and connects all your systems — giving your whole team superpowers.",
	},
	layout: {
		skipToContent: "Skip to content",
	},
	nav: {
		product: "Product",
		useCases: "Use Cases",
		apps: "Apps",
		blog: "Blog",
		login: "Login",
		requestAccess: "Request Access",
		toggleTheme: "Toggle theme",
		openMenu: "Open menu",
		languageLabel: "Language",
	},
	footer: {
		tagline: "Helping brands thrive in the age of AI Commerce.",
		product: "Product",
		appStore: "App Store",
		howItWorks: "How It Works",
		whyTedix: "Why Tedix",
		company: "Company",
		blog: "Blog",
		contact: "Contact",
		legal: "Legal",
		imprint: "Imprint",
		terms: "Terms of Service",
		privacy: "Privacy Policy",
		cookies: "Cookie Policy",
		cookieSettings: "Cookie Settings",
		rights: "All rights reserved.",
	},
	consent: {
		ariaLabel: "Cookie preferences",
		title: "Cookie preferences",
		description: "We use necessary storage for site preferences. Analytics runs only if you allow it.",
		policy: "Cookie Policy",
		reject: "Reject non-essential",
		manage: "Manage",
		accept: "Accept all",
		dialogTitle: "Manage cookie preferences",
		dialogDescription:
			"Choose which optional services can run on this site. You can change this anytime from the footer.",
		necessary: "Necessary",
		necessaryDescription: "Required for security, page rendering, and saved site preferences.",
		analytics: "Analytics",
		analyticsDescription: "Helps us understand site usage and AI crawler visits so we can improve Tedix.",
		cancel: "Cancel",
		saveNecessary: "Save necessary only",
		save: "Save preferences",
	},
	home: {
		hero: {
			line1: "Automate your",
			line2: "company with",
			line3: "the power of AI.",
			subtitleIntro: "No code. No complexity. Just natural language.",
			subtitleHighlight: "Corporate Safe.",
			description:
				"Give each teammate an AI assistant that learns your business, automates workflows, and connects all your systems — giving your whole team superpowers.",
			primaryCta: "Request Invite Access",
			secondaryCta: "See how it works",
			trustSignals: ["GDPR Compliant", "Enterprise-Ready", "Auditable AI", "Made in Germany"],
			betaBadge: "Invite-Only Beta — Limited Spots",
		},
		challenge: {
			eyebrow: "The challenge",
			title: "The AI promise vs. reality",
			description: "Tired of hearing AI can do everything — but still don’t know how to leverage it?",
			cards: [
				{
					badge: "Complexity",
					title: "Months to deploy AI",
					description:
						"You’ve tried ChatGPT, Claude, etc. but going from “cool demo” to real business value feels impossible.",
					alt: "A business team overwhelmed by the complexity of turning AI demos into production systems",
				},
				{
					badge: "Risks",
					title: "AI experimentation is costly",
					description:
						"Updating your technology stack causes high costs and embeds risks because the technology is still early.",
					alt: "A visual metaphor for expensive and risky AI experimentation",
				},
				{
					badge: "Silos",
					title: "Chaotic information",
					description:
						"Data lives in 15 different tools. Nobody has the full picture. There are many knowledge sources. Decisions take weeks instead of hours.",
					alt: "A stressed worker surrounded by tangled app logos and scattered company data",
				},
			],
			closingPrefix: "You don’t need another AI tool.",
			closingAccent: "You need an AI Assistant that understands your business.",
		},
		useCases: {
			eyebrow: "Proven results",
			titlePrefix: "Real companies.",
			titleAccent: "Real results.",
			description:
				"From global fintechs to one-person companies — see how tedis (the AI Assistants) are already transforming businesses.",
			testimonialLabel: "What clients say",
			brandsLabel: "These brands already sell inside AI chats",
			whereCompany: "Where’s your company?",
			getYourTedi: "Get your Tedi",
			items: [
				{
					badge: "Agentic Commerce",
					title: "Sell your products inside ChatGPT and Claude",
					description:
						"Do you have products and want to sell them in AI chats? Still unsure if it’s worth investing in this new channel? Let your AI worker understand your business and build, deploy, and test an easy prototype — or your entire storefront with product catalog, pricing, and checkout — across ChatGPT, Claude, and Gemini. Automatically. Don’t worry about a thing.",
					quote:
						"Tedix impressed us by implementing our Agentic Products Protocol within days and bringing it to life in the ChatGPT ecosystem. Their platform approach to enabling agentic commerce, combined with exceptional execution, made partnering with them an easy decision.",
					attribution: "Head of Agentic Commerce (AI), Klarna",
					alt: "AI Integration Layer",
				},
				{
					badge: "System Integration",
					title: "Bridge legacy systems and AI — in days, not months",
					description:
						"Is your company struggling to connect existing systems with AI? Your tedi analyzes your infrastructure, identifies the most critical integration point, and connects your core systems to your development tools — so you can start deploying and experimenting right away.",
					quote:
						"As a 10-year-old company, changing existing systems to adopt AI felt impossible. Tedix understood our needs and in a matter of days connected our core system to our development tools.",
					attribution: "Energy & AI",
					alt: "AI Integration Layer",
				},
				{
					badge: "GEO & Content",
					title: "From 0 to full GEO strategy.",
					description:
						"Need to reposition your brand for new customer segments? Your tedi learns your brand voice, researches your industry, and creates high-quality, SEO-optimized content that attracts the right audience — all aligned perfectly to how you sound.",
					quote:
						"The tedi assigned to us surprised us with deep expertise and research-style content perfectly aligned to our brand voice. It was like having a senior content strategist on the team.",
					attribution: "Enterprise client — Expert content delivered autonomously",
					alt: "GEO & Content Strategy",
				},
				{
					badge: "Solo Founder",
					title: "Your AI assistant and teammate that will take tasks away from your shoulders",
					description:
						"Running a company alone with no time to improve your platform, website, or implement new strategies? Your tedi starts as an intern in your company and slowly becomes an expert in your business, growing beyond the initial scope — from minor changes on your website to a full redesign of your brand, all from your Discord channel.",
					quote:
						"As soon as my tedi was assigned, he already knew and had context over my company and services, and quickly grew beyond the initial scope — from minor changes on my site, to GEO optimization to redesigning my entire platform. It’s like having a full team.",
					alt: "Solo founder working with tedi AI",
				},
				{
					badge: "Rapid Deployment",
					title: "A year-long project, delivered in days",
					description:
						"Too many projects, too few hands? Your tedi can take an idea from concept to live platform in days — what would normally take months of planning, development, and deployment. Focus on the vision, let your tedi handle the execution.",
					quote:
						"Tedix brought MiMexTrade to life in a matter of days. What we thought would take over a year was deployed and ready. Now we’re securing the budget to scale it across all of Germany.",
					attribution: "SRE — Mexican Embassy in Germany",
					alt: "MiMexTrade platform built by tedi",
				},
			],
		},
		integrations: {
			eyebrow: "Integrations",
			title: "Connect all your systems in one brain",
			description: "Your tedi plugs into the tools you already use — no custom integrations needed.",
		},
		trust: {
			eyebrow: "Trust & Security",
			title: "Enterprise-grade. Auditable. Yours.",
			cards: [
				{
					title: "GDPR Compliant",
					description:
						"German-made. Your data stays in EU infrastructure. Full data processing agreement included.",
				},
				{
					title: "Every decision auditable",
					description:
						"Your tedi explains why it made every decision, citing specific evidence. Not a black box — a glass box.",
				},
				{
					title: "You own the intelligence",
					description:
						"All knowledge your tedi develops is your intellectual property. Exportable. Portable. Owned by your org.",
				},
				{
					title: "Corporate Safe",
					description:
						"Multi-tenancy, permissions, and guardrails built in. Every AI assistant runs with the exact permissions you define — in its own sandbox, protected from external threats.",
				},
				{
					title: "Zero Integration Complexity",
					description:
						"Your tedi adapts to your existing IT infrastructure — no migrations, no rewrites. Like an intern on day 100, it gets smarter and more knowledgeable about your business over time.",
				},
			],
		},
		timeline: {
			eyebrow: "How it works",
			titleLine1: "From zero to operational",
			titleLine2: "in one week.",
			automationTitle: "Automations",
			activeLabel: "Active",
			intelligenceTitle: "Operational Intelligence",
			steps: [
				{
					number: "1",
					kicker: "Day 1",
					title: "Your Tedi learns your business",
					copy: [
						"Connect your website, documentation, knowledge base, databases, and existing tools. Your Tedi starts understanding how your company works, what matters most, and how your teams operate.",
						"Communicate naturally through Slack, Teams, Discord, Telegram, email, or your preferred workflow. Your Tedi listens, asks questions, and builds context from day one.",
					],
					accent: "violet",
				},
				{
					number: "2",
					kicker: "Week 1",
					title: "It connects your infrastructure",
					copy: [
						"Your Tedi starts mapping relationships across your systems, workflows, and teams. Every interaction strengthens its understanding of your priorities, processes, and operational patterns.",
						"Using natural language, your teams can create workflows, automations, dashboards, and internal tools without engineering bottlenecks. Your existing infrastructure becomes connected instead of fragmented.",
					],
					accent: "blue",
				},
				{
					number: "3",
					kicker: "Month 1",
					title: "It starts taking work off your team",
					copy: [
						"By the first month, your Tedi has built operational memory specific to your business. It understands recurring tasks, approval flows, reporting patterns, customer operations, and internal processes.",
						"Maintaining context continuously. No repeated onboarding. No forgotten context.",
					],
					accent: "fuchsia",
				},
				{
					number: "4",
					kicker: "Continuous Learning",
					title: "Operational Intelligence",
					copy: [
						"It keeps learning and compounds knowledge daily.",
						"Your Tedi continuously monitors operations, identifies inefficiencies, and adapts over time for better decisions, faster execution, fewer manual tasks, and smarter automation across the organization.",
						"Over time, your Tedi becomes operational infrastructure, not just another AI tool.",
					],
					accent: "pink",
				},
			],
			automationRows: [
				"Updating systems",
				"Coordinating workflows",
				"Generating reports",
				"Invoice processing",
				"Customer follow-up",
			],
			intelligenceRows: [
				"Workflow gaps detected",
				"Operational patterns found",
				"Improvements suggested",
				"Performance improved",
			],
			badges: ["Natural language", "Operational memory", "Connected workflows", "Your preferred channels"],
		},
		economics: {
			eyebrow: "The economics",
			titlePrefix: "Why your tedi gets",
			titleAccent: "cheaper over time",
			description: "Every interaction builds intelligence that future interactions reuse — for free.",
			cards: [
				{
					title: "Compiled patterns",
					description:
						"After 3+ successes, your tedi compiles decisions into directives. No LLM call needed next time.",
				},
				{
					title: "Muscle memory",
					description: "Recurring tasks crystallize into executable skills. Zero tokens. Instant execution.",
				},
				{
					title: "Calibrated retrieval",
					description:
						"Useful facts get boosted. Noise gets penalized. Context gets smaller and more precise over time.",
				},
				{
					title: "Auditable intelligence",
					description:
						"Every fact has a confidence score, usage history, and feedback signals. You see exactly why costs dropped.",
				},
			],
		},
		stats: ["tools built", "apps live", "catalog entries", "AI platforms"],
		backedBy: {
			eyebrow: "Backed by",
			bmwk: "German Federal Ministry",
			aiNation: "Accelerator",
			munich: "Innovation Hub",
			reaktor: "Startup Hub",
			state: "U.S. State Dept.",
		},
		blog: {
			eyebrow: "Tedix Blog",
			title: "Check out our blog",
			description:
				"Learn about the latest AI trends, automation playbooks, agentic commerce, and the future of autonomous work.",
			cta: "Read the blog",
		},
		cta: {
			demoTitle: "Ready to deploy your first Autonomous AI worker?",
			demoDescription: "Join teams already operating smarter with tedix.",
			demoCta: "Watch a demo",
			demoUrl: "https://www.youtube.com/watch?v=RM5l4dbC_nc",
			badge: "Invite-Only Beta",
			titleLine1: "This isn’t for",
			titleLine2: "everyone.",
			description:
				"We’re onboarding companies one at a time so every tedi gets the attention it deserves. Currently accepting applications for our closed beta.",
			signals: ["Invite-only access", "Limited spots per cohort", "Next cohort: May 2026"],
			primary: "Request Invite Access",
			footnotes: ["Free to start", "Setup in 24 hours", "No commitment", "Cancel anytime"],
		},
	},
} as const;

type SiteContent = Widen<typeof englishContent>;
export type HomeContent = SiteContent["home"];
export type TimelineContent = HomeContent["timeline"];

const germanContent = {
	meta: {
		title: "Tedix — KI, die Ihr Unternehmen versteht",
		description:
			"Automatisieren Sie Ihr Unternehmen mit KI. Geben Sie jedem Teammitglied einen KI-Assistenten, der Ihr Unternehmen lernt, Workflows automatisiert und alle Systeme verbindet.",
	},
	layout: {
		skipToContent: "Zum Inhalt springen",
	},
	nav: {
		product: "Produkt",
		useCases: "Anwendungsfälle",
		apps: "Apps",
		blog: "Blog",
		login: "Anmelden",
		requestAccess: "Zugang anfragen",
		toggleTheme: "Design umschalten",
		openMenu: "Menü öffnen",
		languageLabel: "Sprache",
	},
	footer: {
		tagline: "Wir helfen Marken, im Zeitalter von AI Commerce zu wachsen.",
		product: "Produkt",
		appStore: "App Store",
		howItWorks: "So funktioniert es",
		whyTedix: "Warum Tedix",
		company: "Unternehmen",
		blog: "Blog",
		contact: "Kontakt",
		legal: "Rechtliches",
		imprint: "Impressum",
		terms: "Nutzungsbedingungen",
		privacy: "Datenschutz",
		cookies: "Cookie-Richtlinie",
		cookieSettings: "Cookie-Einstellungen",
		rights: "Alle Rechte vorbehalten.",
	},
	consent: {
		ariaLabel: "Cookie-Einstellungen",
		title: "Cookie-Einstellungen",
		description:
			"Wir verwenden notwendigen Speicher für Website-Einstellungen. Analytics läuft nur, wenn Sie zustimmen.",
		policy: "Cookie-Richtlinie",
		reject: "Nicht notwendige ablehnen",
		manage: "Verwalten",
		accept: "Alle akzeptieren",
		dialogTitle: "Cookie-Einstellungen verwalten",
		dialogDescription:
			"Wählen Sie, welche optionalen Dienste auf dieser Website laufen dürfen. Sie können dies jederzeit im Footer ändern.",
		necessary: "Notwendig",
		necessaryDescription: "Erforderlich für Sicherheit, Seitendarstellung und gespeicherte Website-Einstellungen.",
		analytics: "Analytics",
		analyticsDescription:
			"Hilft uns, Website-Nutzung und KI-Crawler-Besuche zu verstehen, damit wir Tedix verbessern können.",
		cancel: "Abbrechen",
		saveNecessary: "Nur notwendige speichern",
		save: "Einstellungen speichern",
	},
	home: {
		hero: {
			line1: "Automatisieren Sie",
			line2: "Ihr Unternehmen mit",
			line3: "der Kraft von KI.",
			subtitleIntro: "Kein Code. Keine Komplexität. Nur natürliche Sprache.",
			subtitleHighlight: "Sicher für Unternehmen.",
			description:
				"Geben Sie jedem Teammitglied einen KI-Assistenten, der Ihr Unternehmen lernt, Workflows automatisiert und alle Systeme verbindet — damit Ihr gesamtes Team Superkräfte bekommt.",
			primaryCta: "Einladung anfragen",
			secondaryCta: "So funktioniert es",
			trustSignals: ["DSGVO-konform", "Enterprise-ready", "Prüfbare KI", "Made in Germany"],
			betaBadge: "Invite-only Beta — Begrenzte Plätze",
		},
		challenge: {
			eyebrow: "Die Herausforderung",
			title: "Das KI-Versprechen vs. die Realität",
			description: "Sie hören ständig, KI könne alles — wissen aber noch nicht, wie Sie sie wirklich nutzen?",
			cards: [
				{
					badge: "Komplexität",
					title: "Monate bis zum KI-Einsatz",
					description:
						"Sie haben ChatGPT, Claude und andere Tools getestet, aber der Weg von der coolen Demo zu echtem Geschäftswert fühlt sich unmöglich an.",
					alt: "Ein Business-Team, das von der Komplexität produktiver KI-Systeme überfordert ist",
				},
				{
					badge: "Risiken",
					title: "KI-Experimente sind teuer",
					description:
						"Die Modernisierung Ihres Tech-Stacks verursacht hohe Kosten und bringt Risiken mit sich, weil die Technologie noch jung ist.",
					alt: "Eine visuelle Metapher für teure und riskante KI-Experimente",
				},
				{
					badge: "Silos",
					title: "Chaotische Informationen",
					description:
						"Daten liegen in 15 verschiedenen Tools. Niemand sieht das ganze Bild. Entscheidungen dauern Wochen statt Stunden.",
					alt: "Eine gestresste Person, umgeben von App-Logos und verstreuten Unternehmensdaten",
				},
			],
			closingPrefix: "Sie brauchen kein weiteres KI-Tool.",
			closingAccent: "Sie brauchen einen KI-Assistenten, der Ihr Unternehmen versteht.",
		},
		useCases: {
			eyebrow: "Bewährte Ergebnisse",
			titlePrefix: "Echte Unternehmen.",
			titleAccent: "Echte Ergebnisse.",
			description:
				"Von globalen Fintechs bis zu Solo-Unternehmen — sehen Sie, wie Tedis (die KI-Assistenten) Unternehmen bereits verändern.",
			testimonialLabel: "Was Kunden sagen",
			brandsLabel: "Diese Marken verkaufen bereits in KI-Chats",
			whereCompany: "Wo ist Ihr Unternehmen?",
			getYourTedi: "Tedi anfragen",
			items: [
				{
					badge: "Agentic Commerce",
					title: "Verkaufen Sie Ihre Produkte in ChatGPT und Claude",
					description:
						"Sie haben Produkte und möchten sie in KI-Chats verkaufen? Ihr KI-Mitarbeiter versteht Ihr Geschäft und baut, deployt und testet automatisch einen einfachen Prototyp — oder Ihren gesamten Storefront mit Produktkatalog, Preisen und Checkout — für ChatGPT, Claude und Gemini.",
					quote:
						"Tedix impressed us by implementing our Agentic Products Protocol within days and bringing it to life in the ChatGPT ecosystem. Their platform approach to enabling agentic commerce, combined with exceptional execution, made partnering with them an easy decision.",
					attribution: "Head of Agentic Commerce (AI), Klarna",
					alt: "KI-Integrationsschicht",
				},
				{
					badge: "Systemintegration",
					title: "Legacy-Systeme und KI verbinden — in Tagen statt Monaten",
					description:
						"Hat Ihr Unternehmen Schwierigkeiten, bestehende Systeme mit KI zu verbinden? Ihr Tedi analysiert Ihre Infrastruktur, findet den wichtigsten Integrationspunkt und verbindet Ihre Kernsysteme mit Ihren Entwicklungstools.",
					quote:
						"As a 10-year-old company, changing existing systems to adopt AI felt impossible. Tedix understood our needs and in a matter of days connected our core system to our development tools.",
					attribution: "Energy & AI",
					alt: "KI-Integrationsschicht",
				},
				{
					badge: "GEO & Content",
					title: "Von 0 zur vollständigen GEO-Strategie.",
					description:
						"Sie möchten Ihre Marke für neue Kundensegmente positionieren? Ihr Tedi lernt Ihre Markenstimme, recherchiert Ihre Branche und erstellt hochwertige, SEO-optimierte Inhalte, die zur richtigen Zielgruppe passen.",
					quote:
						"The tedi assigned to us surprised us with deep expertise and research-style content perfectly aligned to our brand voice. It was like having a senior content strategist on the team.",
					attribution: "Enterprise-Kunde — Expertencontent autonom geliefert",
					alt: "GEO- und Content-Strategie",
				},
				{
					badge: "Solo-Founder",
					title: "Ihr KI-Assistent und Teamkollege, der Ihnen Arbeit abnimmt",
					description:
						"Sie führen ein Unternehmen allein und haben keine Zeit, Plattform, Website oder Strategie weiterzuentwickeln? Ihr Tedi startet wie ein Praktikant und wird Schritt für Schritt zum Experten für Ihr Geschäft.",
					quote:
						"As soon as my tedi was assigned, he already knew and had context over my company and services, and quickly grew beyond the initial scope — from minor changes on my site, to GEO optimization to redesigning my entire platform. It’s like having a full team.",
					alt: "Solo-Gründer arbeitet mit Tedi KI",
				},
				{
					badge: "Schnelle Umsetzung",
					title: "Ein Jahresprojekt, geliefert in Tagen",
					description:
						"Zu viele Projekte, zu wenig Hände? Ihr Tedi bringt eine Idee in Tagen von der Konzeption zur Live-Plattform — etwas, das sonst Monate an Planung, Entwicklung und Deployment braucht.",
					quote:
						"Tedix brought MiMexTrade to life in a matter of days. What we thought would take over a year was deployed and ready. Now we’re securing the budget to scale it across all of Germany.",
					attribution: "SRE — Mexikanische Botschaft in Deutschland",
					alt: "MiMexTrade-Plattform, gebaut von Tedi",
				},
			],
		},
		integrations: {
			eyebrow: "Integrationen",
			title: "Verbinden Sie alle Systeme in einem Gehirn",
			description: "Ihr Tedi verbindet sich mit den Tools, die Sie bereits nutzen — ohne individuelle Integrationen.",
		},
		trust: {
			eyebrow: "Vertrauen & Sicherheit",
			title: "Enterprise-tauglich. Prüfbar. Ihr Eigentum.",
			cards: [
				{
					title: "DSGVO-konform",
					description:
						"Made in Germany. Ihre Daten bleiben in EU-Infrastruktur. Ein vollständiger Auftragsverarbeitungsvertrag ist enthalten.",
				},
				{
					title: "Jede Entscheidung prüfbar",
					description:
						"Ihr Tedi erklärt, warum eine Entscheidung getroffen wurde, mit konkreten Nachweisen. Keine Blackbox — eine Glassbox.",
				},
				{
					title: "Ihre Intelligenz gehört Ihnen",
					description:
						"Alles Wissen, das Ihr Tedi entwickelt, ist Ihr geistiges Eigentum. Exportierbar, portabel und im Besitz Ihrer Organisation.",
				},
				{
					title: "Sicher für Unternehmen",
					description:
						"Multi-Tenancy, Berechtigungen und Guardrails sind integriert. Jeder KI-Assistent läuft mit den Berechtigungen, die Sie definieren.",
				},
				{
					title: "Keine Integrationskomplexität",
					description:
						"Ihr Tedi passt sich Ihrer bestehenden IT-Infrastruktur an — keine Migrationen, keine Rewrites. Mit der Zeit wird er immer klüger.",
				},
			],
		},
		timeline: {
			eyebrow: "So funktioniert es",
			titleLine1: "Von null zu operational",
			titleLine2: "in einer Woche.",
			automationTitle: "Automatisierungen",
			activeLabel: "Aktiv",
			intelligenceTitle: "Operative Intelligenz",
			steps: [
				{
					number: "1",
					kicker: "Tag 1",
					title: "Ihr Tedi lernt Ihr Unternehmen",
					copy: [
						"Verbinden Sie Website, Dokumentation, Knowledge Base, Datenbanken und bestehende Tools. Ihr Tedi versteht, wie Ihr Unternehmen arbeitet, was wichtig ist und wie Ihre Teams funktionieren.",
						"Kommunizieren Sie natürlich über Slack, Teams, Discord, Telegram, E-Mail oder Ihren bevorzugten Workflow. Ihr Tedi hört zu, stellt Fragen und baut vom ersten Tag an Kontext auf.",
					],
					accent: "violet",
				},
				{
					number: "2",
					kicker: "Woche 1",
					title: "Er verbindet Ihre Infrastruktur",
					copy: [
						"Ihr Tedi kartiert Beziehungen zwischen Systemen, Workflows und Teams. Jede Interaktion stärkt sein Verständnis Ihrer Prioritäten, Prozesse und operativen Muster.",
						"Mit natürlicher Sprache können Teams Workflows, Automatisierungen, Dashboards und interne Tools erstellen — ohne Engineering-Engpässe.",
					],
					accent: "blue",
				},
				{
					number: "3",
					kicker: "Monat 1",
					title: "Er nimmt Ihrem Team Arbeit ab",
					copy: [
						"Nach dem ersten Monat hat Ihr Tedi ein operatives Gedächtnis aufgebaut, das spezifisch zu Ihrem Unternehmen passt.",
						"Kontext bleibt kontinuierlich erhalten. Kein wiederholtes Onboarding. Kein vergessener Kontext.",
					],
					accent: "fuchsia",
				},
				{
					number: "4",
					kicker: "Kontinuierliches Lernen",
					title: "Operative Intelligenz",
					copy: [
						"Er lernt weiter und baut täglich Wissen auf.",
						"Ihr Tedi überwacht Abläufe kontinuierlich, erkennt Ineffizienzen und passt sich für bessere Entscheidungen, schnellere Ausführung und weniger manuelle Arbeit an.",
						"Mit der Zeit wird Ihr Tedi operative Infrastruktur — nicht nur ein weiteres KI-Tool.",
					],
					accent: "pink",
				},
			],
			automationRows: [
				"Systeme aktualisieren",
				"Workflows koordinieren",
				"Reports erstellen",
				"Rechnungen verarbeiten",
				"Kunden nachfassen",
			],
			intelligenceRows: [
				"Workflow-Lücken erkannt",
				"Operative Muster gefunden",
				"Verbesserungen vorgeschlagen",
				"Performance verbessert",
			],
			badges: ["Natürliche Sprache", "Operatives Gedächtnis", "Verbundene Workflows", "Ihre bevorzugten Kanäle"],
		},
		economics: {
			eyebrow: "Die Ökonomie",
			titlePrefix: "Warum Ihr Tedi mit der Zeit",
			titleAccent: "günstiger wird",
			description: "Jede Interaktion baut Intelligenz auf, die spätere Interaktionen kostenlos wiederverwenden.",
			cards: [
				{
					title: "Kompilierte Muster",
					description:
						"Nach mehr als 3 Erfolgen kompiliert Ihr Tedi Entscheidungen zu Direktiven. Beim nächsten Mal ist kein LLM-Call nötig.",
				},
				{
					title: "Muscle Memory",
					description: "Wiederkehrende Aufgaben kristallisieren zu ausführbaren Skills. Null Tokens. Sofortige Ausführung.",
				},
				{
					title: "Kalibrierter Abruf",
					description:
						"Nützliche Fakten werden verstärkt, Rauschen wird reduziert. Kontext wird mit der Zeit kleiner und präziser.",
				},
				{
					title: "Prüfbare Intelligenz",
					description:
						"Jeder Fakt hat Confidence Score, Nutzungshistorie und Feedbacksignale. Sie sehen genau, warum Kosten sinken.",
				},
			],
		},
		stats: ["Tools gebaut", "Apps live", "Katalogeinträge", "KI-Plattformen"],
		backedBy: {
			eyebrow: "Unterstützt von",
			bmwk: "Bundesministerium",
			aiNation: "Accelerator",
			munich: "Innovation Hub",
			reaktor: "Startup Hub",
			state: "U.S. State Dept.",
		},
		blog: {
			eyebrow: "Tedix Blog",
			title: "Entdecken Sie unseren Blog",
			description:
				"Lesen Sie über die neuesten KI-Trends, Automatisierungs-Playbooks, Agentic Commerce und die Zukunft autonomer Arbeit.",
			cta: "Blog lesen",
		},
		cta: {
			demoTitle: "Bereit, Ihren ersten autonomen KI-Worker einzusetzen?",
			demoDescription: "Schließen Sie sich Teams an, die mit Tedix bereits smarter arbeiten.",
			demoCta: "Demo ansehen",
			demoUrl: "https://www.youtube.com/watch?v=RM5l4dbC_nc",
			badge: "Invite-only Beta",
			titleLine1: "Das ist nicht",
			titleLine2: "für alle.",
			description:
				"Wir onboarden Unternehmen einzeln, damit jeder Tedi die Aufmerksamkeit bekommt, die er verdient. Aktuell nehmen wir Bewerbungen für die geschlossene Beta an.",
			signals: ["Zugang nur per Einladung", "Begrenzte Plätze pro Kohorte", "Nächste Kohorte: Mai 2026"],
			primary: "Einladung anfragen",
			footnotes: ["Kostenlos starten", "Setup in 24 Stunden", "Keine Verpflichtung", "Jederzeit kündbar"],
		},
	},
} satisfies SiteContent;

const spanishContent = {
	meta: {
		title: "Tedix — IA que aprende tu negocio",
		description:
			"Automatiza tu empresa con IA. Dale a cada compañero un asistente de IA que aprende tu negocio, automatiza flujos y conecta todos tus sistemas.",
	},
	layout: {
		skipToContent: "Saltar al contenido",
	},
	nav: {
		product: "Producto",
		useCases: "Casos de uso",
		apps: "Apps",
		blog: "Blog",
		login: "Iniciar sesión",
		requestAccess: "Solicitar acceso",
		toggleTheme: "Cambiar tema",
		openMenu: "Abrir menú",
		languageLabel: "Idioma",
	},
	footer: {
		tagline: "Ayudamos a las marcas a crecer en la era del AI Commerce.",
		product: "Producto",
		appStore: "App Store",
		howItWorks: "Cómo funciona",
		whyTedix: "Por qué Tedix",
		company: "Empresa",
		blog: "Blog",
		contact: "Contacto",
		legal: "Legal",
		imprint: "Aviso legal",
		terms: "Términos de servicio",
		privacy: "Política de privacidad",
		cookies: "Política de cookies",
		cookieSettings: "Configuración de cookies",
		rights: "Todos los derechos reservados.",
	},
	consent: {
		ariaLabel: "Preferencias de cookies",
		title: "Preferencias de cookies",
		description:
			"Usamos almacenamiento necesario para las preferencias del sitio. Analytics solo se ejecuta si lo permites.",
		policy: "Política de cookies",
		reject: "Rechazar no esenciales",
		manage: "Gestionar",
		accept: "Aceptar todo",
		dialogTitle: "Gestionar preferencias de cookies",
		dialogDescription:
			"Elige qué servicios opcionales pueden ejecutarse en este sitio. Puedes cambiarlo en cualquier momento desde el pie de página.",
		necessary: "Necesarias",
		necessaryDescription: "Requeridas para seguridad, renderizado de páginas y preferencias guardadas del sitio.",
		analytics: "Analytics",
		analyticsDescription:
			"Nos ayuda a entender el uso del sitio y las visitas de crawlers de IA para mejorar Tedix.",
		cancel: "Cancelar",
		saveNecessary: "Guardar solo necesarias",
		save: "Guardar preferencias",
	},
	home: {
		hero: {
			line1: "Automatiza tu",
			line2: "empresa con",
			line3: "el poder de la IA.",
			subtitleIntro: "Sin código. Sin complejidad. Solo lenguaje natural.",
			subtitleHighlight: "Seguro para empresas.",
			description:
				"Dale a cada compañero un asistente de IA que aprende tu negocio, automatiza flujos y conecta todos tus sistemas — para darle superpoderes a todo tu equipo.",
			primaryCta: "Solicitar invitación",
			secondaryCta: "Ver cómo funciona",
			trustSignals: ["Cumple con GDPR", "Listo para empresas", "IA auditable", "Hecho en Alemania"],
			betaBadge: "Beta solo por invitación — Plazas limitadas",
		},
		challenge: {
			eyebrow: "El reto",
			title: "La promesa de la IA vs. la realidad",
			description: "¿Cansado de oír que la IA puede hacerlo todo, pero sin saber cómo aprovecharla?",
			cards: [
				{
					badge: "Complejidad",
					title: "Meses para desplegar IA",
					description:
						"Has probado ChatGPT, Claude y otras herramientas, pero pasar de una demo interesante a valor real de negocio parece imposible.",
					alt: "Un equipo de negocio abrumado por la complejidad de convertir demos de IA en sistemas productivos",
				},
				{
					badge: "Riesgos",
					title: "Experimentar con IA es caro",
					description:
						"Actualizar tu stack tecnológico genera costes altos y añade riesgos porque la tecnología todavía es nueva.",
					alt: "Una metáfora visual de experimentación con IA costosa y arriesgada",
				},
				{
					badge: "Silos",
					title: "Información caótica",
					description:
						"Los datos viven en 15 herramientas diferentes. Nadie tiene la imagen completa. Las decisiones tardan semanas en vez de horas.",
					alt: "Una persona estresada rodeada de logos de apps y datos dispersos de la empresa",
				},
			],
			closingPrefix: "No necesitas otra herramienta de IA.",
			closingAccent: "Necesitas un asistente de IA que entienda tu negocio.",
		},
		useCases: {
			eyebrow: "Resultados comprobados",
			titlePrefix: "Empresas reales.",
			titleAccent: "Resultados reales.",
			description:
				"Desde fintechs globales hasta empresas de una sola persona — mira cómo los Tedis (asistentes de IA) ya están transformando negocios.",
			testimonialLabel: "Lo que dicen los clientes",
			brandsLabel: "Estas marcas ya venden dentro de chats de IA",
			whereCompany: "¿Dónde está tu empresa?",
			getYourTedi: "Consigue tu Tedi",
			items: [
				{
					badge: "Agentic Commerce",
					title: "Vende tus productos dentro de ChatGPT y Claude",
					description:
						"¿Tienes productos y quieres venderlos en chats de IA? Tu trabajador de IA entiende tu negocio y construye, despliega y prueba automáticamente un prototipo — o tu tienda completa con catálogo, precios y checkout — en ChatGPT, Claude y Gemini.",
					quote:
						"Tedix impressed us by implementing our Agentic Products Protocol within days and bringing it to life in the ChatGPT ecosystem. Their platform approach to enabling agentic commerce, combined with exceptional execution, made partnering with them an easy decision.",
					attribution: "Head of Agentic Commerce (AI), Klarna",
					alt: "Capa de integración de IA",
				},
				{
					badge: "Integración de sistemas",
					title: "Conecta sistemas legacy e IA — en días, no meses",
					description:
						"¿Tu empresa tiene problemas para conectar sistemas existentes con IA? Tu Tedi analiza tu infraestructura, identifica el punto de integración crítico y conecta tus sistemas principales con tus herramientas de desarrollo.",
					quote:
						"As a 10-year-old company, changing existing systems to adopt AI felt impossible. Tedix understood our needs and in a matter of days connected our core system to our development tools.",
					attribution: "Energía & IA",
					alt: "Capa de integración de IA",
				},
				{
					badge: "GEO & Contenido",
					title: "De 0 a una estrategia GEO completa.",
					description:
						"¿Necesitas reposicionar tu marca para nuevos segmentos? Tu Tedi aprende tu voz de marca, investiga tu industria y crea contenido de alta calidad optimizado para SEO.",
					quote:
						"The tedi assigned to us surprised us with deep expertise and research-style content perfectly aligned to our brand voice. It was like having a senior content strategist on the team.",
					attribution: "Cliente enterprise — Contenido experto entregado de forma autónoma",
					alt: "Estrategia GEO y de contenido",
				},
				{
					badge: "Solo Founder",
					title: "Tu asistente y compañero de IA que te quita tareas de encima",
					description:
						"¿Diriges una empresa solo y no tienes tiempo para mejorar tu plataforma, web o estrategia? Tu Tedi empieza como un interno y poco a poco se convierte en experto en tu negocio.",
					quote:
						"As soon as my tedi was assigned, he already knew and had context over my company and services, and quickly grew beyond the initial scope — from minor changes on my site, to GEO optimization to redesigning my entire platform. It’s like having a full team.",
					alt: "Fundador trabajando con Tedi IA",
				},
				{
					badge: "Despliegue rápido",
					title: "Un proyecto de un año, entregado en días",
					description:
						"¿Demasiados proyectos y pocas manos? Tu Tedi puede llevar una idea de concepto a plataforma en vivo en días — algo que normalmente requeriría meses de planificación, desarrollo y despliegue.",
					quote:
						"Tedix brought MiMexTrade to life in a matter of days. What we thought would take over a year was deployed and ready. Now we’re securing the budget to scale it across all of Germany.",
					attribution: "SRE — Embajada de México en Alemania",
					alt: "Plataforma MiMexTrade creada por Tedi",
				},
			],
		},
		integrations: {
			eyebrow: "Integraciones",
			title: "Conecta todos tus sistemas en un solo cerebro",
			description: "Tu Tedi se conecta con las herramientas que ya usas — sin integraciones a medida.",
		},
		trust: {
			eyebrow: "Confianza & Seguridad",
			title: "Nivel enterprise. Auditable. Tuyo.",
			cards: [
				{
					title: "Cumple con GDPR",
					description: "Hecho en Alemania. Tus datos permanecen en infraestructura de la UE. DPA incluido.",
				},
				{
					title: "Cada decisión es auditable",
					description:
						"Tu Tedi explica por qué tomó cada decisión, citando evidencia específica. No es una caja negra — es una caja de cristal.",
				},
				{
					title: "La inteligencia es tuya",
					description:
						"Todo el conocimiento que desarrolla tu Tedi es propiedad intelectual de tu organización. Exportable, portable y tuyo.",
				},
				{
					title: "Seguro para empresas",
					description:
						"Multi-tenancy, permisos y guardrails incluidos. Cada asistente de IA corre con los permisos exactos que defines.",
				},
				{
					title: "Cero complejidad de integración",
					description:
						"Tu Tedi se adapta a tu infraestructura IT existente — sin migraciones ni reescrituras. Con el tiempo entiende mejor tu negocio.",
				},
			],
		},
		timeline: {
			eyebrow: "Cómo funciona",
			titleLine1: "De cero a operativo",
			titleLine2: "en una semana.",
			automationTitle: "Automatizaciones",
			activeLabel: "Activo",
			intelligenceTitle: "Inteligencia operativa",
			steps: [
				{
					number: "1",
					kicker: "Día 1",
					title: "Tu Tedi aprende tu negocio",
					copy: [
						"Conecta tu web, documentación, base de conocimiento, bases de datos y herramientas existentes. Tu Tedi empieza a entender cómo funciona tu empresa, qué importa y cómo operan tus equipos.",
						"Comunícate naturalmente por Slack, Teams, Discord, Telegram, email o tu flujo preferido. Tu Tedi escucha, hace preguntas y construye contexto desde el primer día.",
					],
					accent: "violet",
				},
				{
					number: "2",
					kicker: "Semana 1",
					title: "Conecta tu infraestructura",
					copy: [
						"Tu Tedi empieza a mapear relaciones entre sistemas, flujos y equipos. Cada interacción fortalece su comprensión de tus prioridades, procesos y patrones operativos.",
						"Con lenguaje natural, tus equipos pueden crear flujos, automatizaciones, dashboards y herramientas internas sin bloqueos de ingeniería.",
					],
					accent: "blue",
				},
				{
					number: "3",
					kicker: "Mes 1",
					title: "Empieza a quitar trabajo a tu equipo",
					copy: [
						"Para el primer mes, tu Tedi ya construyó memoria operativa específica para tu negocio.",
						"Mantiene contexto continuamente. Sin onboarding repetido. Sin contexto olvidado.",
					],
					accent: "fuchsia",
				},
				{
					number: "4",
					kicker: "Aprendizaje continuo",
					title: "Inteligencia operativa",
					copy: [
						"Sigue aprendiendo y acumula conocimiento cada día.",
						"Tu Tedi monitorea operaciones continuamente, identifica ineficiencias y se adapta para mejores decisiones, ejecución más rápida y menos trabajo manual.",
						"Con el tiempo, tu Tedi se convierte en infraestructura operativa — no solo otra herramienta de IA.",
					],
					accent: "pink",
				},
			],
			automationRows: [
				"Actualizar sistemas",
				"Coordinar flujos",
				"Generar reportes",
				"Procesar facturas",
				"Seguimiento a clientes",
			],
			intelligenceRows: [
				"Brechas de workflow detectadas",
				"Patrones operativos encontrados",
				"Mejoras sugeridas",
				"Rendimiento mejorado",
			],
			badges: ["Lenguaje natural", "Memoria operativa", "Workflows conectados", "Tus canales preferidos"],
		},
		economics: {
			eyebrow: "La economía",
			titlePrefix: "Por qué tu Tedi se vuelve",
			titleAccent: "más barato con el tiempo",
			description: "Cada interacción construye inteligencia que futuras interacciones reutilizan gratis.",
			cards: [
				{
					title: "Patrones compilados",
					description:
						"Después de 3+ éxitos, tu Tedi compila decisiones en directivas. La próxima vez no necesita una llamada al LLM.",
				},
				{
					title: "Memoria muscular",
					description: "Las tareas recurrentes cristalizan en skills ejecutables. Cero tokens. Ejecución instantánea.",
				},
				{
					title: "Recuperación calibrada",
					description:
						"Los hechos útiles se refuerzan. El ruido se penaliza. El contexto se vuelve más pequeño y preciso con el tiempo.",
				},
				{
					title: "Inteligencia auditable",
					description:
						"Cada hecho tiene puntuación de confianza, historial de uso y señales de feedback. Ves exactamente por qué bajan los costes.",
				},
			],
		},
		stats: ["tools creados", "apps en vivo", "entradas de catálogo", "plataformas de IA"],
		backedBy: {
			eyebrow: "Respaldado por",
			bmwk: "Ministerio Federal Alemán",
			aiNation: "Accelerator",
			munich: "Innovation Hub",
			reaktor: "Startup Hub",
			state: "U.S. State Dept.",
		},
		blog: {
			eyebrow: "Blog de Tedix",
			title: "Explora nuestro blog",
			description:
				"Aprende sobre las últimas tendencias de IA, playbooks de automatización, agentic commerce y el futuro del trabajo autónomo.",
			cta: "Leer el blog",
		},
		cta: {
			demoTitle: "¿Listo para desplegar tu primer worker autónomo de IA?",
			demoDescription: "Únete a los equipos que ya operan de forma más inteligente con Tedix.",
			demoCta: "Ver demo",
			demoUrl: "https://www.youtube.com/watch?v=RM5l4dbC_nc",
			badge: "Beta solo por invitación",
			titleLine1: "Esto no es",
			titleLine2: "para todos.",
			description:
				"Incorporamos empresas una por una para que cada Tedi reciba la atención que merece. Actualmente aceptamos solicitudes para nuestra beta cerrada.",
			signals: ["Acceso solo por invitación", "Plazas limitadas por cohorte", "Próxima cohorte: mayo de 2026"],
			primary: "Solicitar invitación",
			footnotes: ["Gratis para empezar", "Setup en 24 horas", "Sin compromiso", "Cancela cuando quieras"],
		},
	},
} satisfies SiteContent;

export const siteContent = {
	en: englishContent,
	de: germanContent,
	es: spanishContent,
} satisfies Record<Locale, SiteContent>;

export function isLocale(value: string | undefined): value is Locale {
	return Boolean(value && value in supportedLocales);
}

export function getLocaleContent(locale: string | undefined): SiteContent {
	return siteContent[isLocale(locale) ? locale : defaultLocale];
}

export function localizeHomePath(locale: Locale, hash = "") {
	const suffix = hash ? `#${hash.replace(/^#/, "")}` : "";
	return locale === defaultLocale ? `/${suffix}` : `/${locale}/${suffix}`;
}

export function switchLocalePath(pathname: string, targetLocale: Locale) {
	const cleanPath = pathname.replace(/^\/(de|es)(?=\/|$)/, "") || "/";
	if (cleanPath !== "/") return cleanPath;
	return localizeHomePath(targetLocale);
}

export function isLocalizedHomePath(pathname: string) {
	return pathname === "/" || pathname === "/de/" || pathname === "/de" || pathname === "/es/" || pathname === "/es";
}

export function getHomeAlternateLinks(site: URL | undefined) {
	if (!site) return [];
	return [
		...supportedLocaleCodes.map((locale) => ({
			hreflang: locale,
			href: new URL(localizeHomePath(locale), site).toString(),
		})),
		{
			hreflang: "x-default",
			href: new URL(localizeHomePath(defaultLocale), site).toString(),
		},
	];
}

export function getOgLocale(locale: Locale) {
	return {
		en: "en_US",
		de: "de_DE",
		es: "es_ES",
	}[locale];
}
