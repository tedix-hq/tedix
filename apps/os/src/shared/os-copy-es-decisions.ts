export const SPANISH_LEARNING_COPY = {
	preference: (sentence: string) =>
		`Entendido — tendré en cuenta tu preferencia: ${sentence}`,
	replied:
		"Han respondido. Este resultado ayudará a ordenar las próximas sugerencias.",
	shorter: (subject: string) =>
		`Entendido — textos más breves para ${subject}.`,
	less: (subject: string) =>
		`Entendido — menos sugerencias así para ${subject}.`,
	later: (subject: string) =>
		`Entendido — ${subject} puede esperar. Ajustaré lo que viene después.`,
	noted: (subject: string) =>
		`Entendido — tendré esto en cuenta para la próxima sugerencia de ${subject}.`,
	undo: "Deshacer aprendizaje",
	undone: "Aprendizaje corregido. Tu decisión no cambia.",
	failed: "No se pudo corregir el aprendizaje. Inténtalo de nuevo.",
	why: "¿Por qué esto?",
	signals: "Señales utilizadas",
	evidence: "Registros de respaldo",
	initial: "Aprenderé de tu próxima elección.",
	lessons: "Lecciones utilizadas",
};

export const SPANISH_FEED_DECK_VISUAL_COPY = {
	agentSession: "Tu asistente de programación",
	projectProposer: (name: string, project?: string) =>
		`${name} (para ${project ?? "este proyecto"})`,
	publishHomeCta:
		"¿Publicar la llamada a la acción actualizada de la página de inicio?",
	more: "Más",
	less: "Menos",
	source: "Abrir fuente",
	linkedPage: "página enlazada",
	workspaceDocument: "Abrir documento del espacio",
	document: "Abrir documento",
	workRecord: "Abrir tarea",
	openSite: (site: string) => `Abrir ${site}`,
	context: "Lo que debes saber",
	choices: "Qué hace cada opción",
	learning: "Aprendiendo tus preferencias",
	clear: "Todo decidido",
	nothingWaiting: "Nada pendiente para ti",
	decisionHistory: "Ver tus decisiones",
	shortcutList: [
		["Y", "Aprobar"],
		["N", "Rechazar"],
		["E", "Cambiar…"],
		["L", "Ahora no"],
		["D", "Decide por mí"],
		["→ o J", "Siguiente tarjeta"],
		["← o K", "Tarjeta anterior"],
		["I", "Contexto"],
		["?", "Atajos de teclado"],
		["Esc", "Cerrar"],
	],
	shortcutsTitle: "Atajos de teclado",
	shortcutHint: ["Pulsa", "para ver los atajos"],
	thisMorning: "Esta mañana",
	thisAfternoon: "Esta tarde",
	thisEvening: "Esta noche",
	earlier: "Antes",
	doneToday: (count: number) =>
		`${count} ${count === 1 ? "decisión tomada" : "decisiones tomadas"} hoy`,
};

export const SPANISH_DECISION_DECK_COPY = {
	approvalActor: "tu agente",
	approvalSummary: (source: string) =>
		`Permitir que ${source} ejecute la acción solicitada. Revisa la operación y el destino exactos en Detalles antes de aprobar.`,
	testLoginSummary: (source: string) =>
		`Permitir que ${source} inicie sesión con un usuario ficticio para comprobar la corrección. El enlace de prueba se queda con el agente; no se envía ningún correo.`,
	explicitApproval:
		"Esta acción necesita tu aprobación explícita. No se puede delegar.",
	filters: "Buscar una decisión",
	noMatches: "Ninguna decisión coincide con estos filtros",
	workOverview: "Ver trabajo",
	weeklyTitle: "Lo que aprendí de ti esta semana",
	weeklyScope:
		"Tus decisiones recientes, con enlaces para revisarlas. Las correcciones reinician las aprobaciones sin cambios.",
	learnedApprovals: (count: number) => `${count} aprobaciones sin cambios`,
	readReceipt: "Ver registro",
	workViews: "Vistas de trabajo",
	deck: "Decisiones",
	feed: "Actividad",
	loadingApp: "Cargando tu app de trabajo…",
	appUnavailable: "No se pudo cargar tu app de trabajo.",
	installApp:
		"Elige las apps de decisiones y actividad en tu espacio para empezar.",
	openWorkspaces: "Abrir espacios",
	retry: "Reintentar",
	title: "Una decisión a la vez",
	intro: "Decide unas pocas cosas y sigue con tu día.",
	shortcuts:
		"N Rechazar · Y Aprobar · ←/→ Anterior o siguiente · E Cambiar… · L Ahora no · D Decide por mí · ? Por qué veo esto",
	left: (count: number) => `${count} pendientes`,
	position: (current: number, total: number) => `${current} de ${total}`,
	today: (done: number, goal: number) => `${done}/${goal} hoy`,
	clear: "Todo decidido",
	nextBatch: (time: string) => `Próximas tarjetas a las ${time}`,
	dailyGoal: (done: number, goal: number) =>
		`${done}/${goal} del objetivo diario`,
	streak: (days: number) => `${days} días seguidos`,
	nobodyOn: "Nadie se ha encargado todavía. Elige quién da el siguiente paso.",
	revalidate:
		"El plazo ha pasado. Revisa la fuente antes de pedir una nueva decisión.",
	expires: (minutes: number) =>
		minutes <= 0
			? "Caducada: revisa la fuente antes de decidir"
			: `Caduca en ${minutes} min`,
	metrics: {
		title: "Tu atención",
		loaded:
			"Tu actividad reciente registrada. Los totales pueden estar incompletos.",
		time: "Tiempo para decidir",
		delegation: "Decide por mí",
		cards: "Tarjetas de hoy",
		visits: "Visitas de hoy",
		corrections: "Correcciones",
		unavailable: "No se pudo cargar el uso de tu atención.",
		byClassTitle: "Decididas sin detalles, por tipo de tarjeta",
		byClassValue: (share: string, decisions: string) =>
			`${share} de ${decisions}`,
		byClassHint:
			"Por debajo del 80 % ese tipo de tarjeta necesita un resumen más claro, no más detalles.",
	},
	cardKinds: {
		outbound: "Aprobar correo",
		proposal: "Siguiente paso",
		question: "Solicitud",
		approval: "Tu aprobación",
		decision: "Solicitud",
		adr: "Decisión de arquitectura",
	} as Record<string, string>,
	kinds: {
		all: "Todos los tipos",
		send: "Enviar",
		decide: "Decidir",
		approve_draft: "Aprobar borrador",
		answer: "Responder",
		consent: "Consentir",
		drafted_not_sent: "Redactado, sin enviar",
	} as Record<string, string>,
	ask: {
		overdue: "Vencido",
		handled: "Resuelto",
		expired: "Caducado",
		overdueSince: (when: string) => `Vencido desde ${when}`,
		due: (when: string) => `Vence ${when}`,
		expires: (when: string) => `Caduca ${when}`,
		draftedNotSent: "Redactado, sin enviar",
	},
	notUseful: {
		button: "Esta tarjeta no es útil…",
		prompt: "¿Por qué no es útil esta tarjeta?",
		reasons: {
			already_decided: "Ya decidido",
			expired: "Caducado",
			agent_could_do: "El agente puede hacerlo",
			duplicate: "Duplicado",
			not_for_me: "No es para mí",
		},
		done: "Retirada. Tedix aprenderá de esto.",
		rule: (sentence: string) => `A partir de ahora: ${sentence}`,
		undo: "Deshacer",
	},
	outcome: {
		notNeeded: "No necesario",
		notNeededLine: (reason: string, time?: string) =>
			`Dijiste que no hace falta — ${reason}${time ? ` · ${time}` : ""}`,
		withdrawn: "Retirada",
		withdrawnLine:
			"La retiró el agente que preguntó. No hacía falta respuesta.",
		answered: "Respondida",
		answeredLine: "Respuesta guardada",
		declined: "Rechazada",
		answeredBy: (name: string) => `Por ${name}`,
		unknownResponder: "Autor de la respuesta desconocido",
		expired: "Caducada",
		expiredLine: "Caducó sin respuesta",
		reasons: {
			already_decided: "ya decidido",
			expired: "ya no es actual",
			agent_could_do: "un agente puede hacerlo",
			duplicate: "duplicada",
			not_for_me: "no es para mí",
		},
	},
	pipeline: {
		lastCleaned: (time: string) => `Última limpieza ${time}`,
		neverCleaned: "Sin limpieza todavía",
		stale: (hours: number) =>
			`La limpieza de Decisiones no se ejecuta desde hace más de ${hours} h. Pueden quedar tarjetas caducadas o duplicadas.`,
		rules: "Reglas aprendidas",
		remove: "Quitar",
		removeRule: (sentence: string) => `Quitar regla: ${sentence}`,
		confirmTitle: "¿Quitar esta regla aprendida?",
		confirmDescription: (sentence: string) =>
			`«${sentence}» dejará de influir en tus tarjetas. No se puede deshacer.`,
		removing: "Quitando…",
		cancel: "Cancelar",
		loadFailed: "No se pudo cargar el estado de la limpieza",
		metrics: (cards: number, notUseful: string) =>
			`${cards} tarjetas a las 08:30 · ${notUseful} no útiles`,
	},
	curationInbox: {
		title: "Tarjetas ordenadas por tu curador",
		empty: "No hay tarjetas abiertas en tu bandeja de curación.",
		rankedLower: "Prioridad baja",
		incomplete: "Solo se muestran las primeras tarjetas.",
		loading: "Cargando tu bandeja de curación",
		error: "No se pudo cargar tu bandeja de curación.",
		retry: "Reintentar",
	},
	projects: {
		Examples: "Ejemplos",
		Unfiled: "Sin proyecto",
		Organization: "Organización",
	},
	projectUnavailable: "Proyecto no disponible",
};
