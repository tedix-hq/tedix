// No offline cache: tenant data and authentication stay on the network.
self.addEventListener("activate", (event) =>
	event.waitUntil(self.clients.claim()),
);
// A notification opens Decisions, or the exact workspace / Work coding target
// (approval, question, or Attempt changed file) it is about. Anything else a
// payload names, another site included, falls back to Decisions.
const DECK_PATH = "/work?tab=needs-you&type=decisions";
const ALLOWED_PATH =
	/^(\/workspace\/[0-9a-f-]{36}|\/work\/interactions\/[0-9a-f-]{36}|\/work\/items\/[0-9a-f-]{36}|\/work\/approvals)$/i;
const SAFE_QUERY = /^(\?[A-Za-z0-9=&%:._/-]*)?$/;
function notificationPath(url) {
	if (typeof url !== "string" || !url.startsWith("/") || url.startsWith("//"))
		return DECK_PATH;
	if (url.includes("..") || url.includes("\\")) return DECK_PATH;
	let parsed;
	try {
		parsed = new URL(url, self.location.origin);
	} catch {
		return DECK_PATH;
	}
	if (parsed.origin !== self.location.origin) return DECK_PATH;
	if (!ALLOWED_PATH.test(parsed.pathname)) return DECK_PATH;
	if (!SAFE_QUERY.test(parsed.search)) return DECK_PATH;
	return `${parsed.pathname}${parsed.search}`;
}
self.addEventListener("push", (event) => {
	event.waitUntil(
		(async () => {
			let data;
			try {
				data = event.data?.json();
			} catch {
				return;
			}
			if (
				!data ||
				typeof data.title !== "string" ||
				typeof data.body !== "string"
			)
				return;
			// A push that carries the person's unread total also updates the
			// number on the installed app's icon, even while the app is closed.
			if (Number.isFinite(data.unreadCount) && self.navigator.setAppBadge) {
				await (
					data.unreadCount > 0
						? self.navigator.setAppBadge(data.unreadCount)
						: self.navigator.clearAppBadge()
				).catch(() => {});
			}
			const clients = await self.clients.matchAll({
				type: "window",
				includeUncontrolled: true,
			});
			const visible = await Promise.all(
				clients
					.filter((client) => client.visibilityState === "visible")
					.map(
						(client) =>
							new Promise((resolve) => {
								const channel = new MessageChannel();
								const timer = setTimeout(() => {
									channel.port1.close();
									resolve(false);
								}, 250);
								channel.port1.onmessage = (event) => {
									clearTimeout(timer);
									channel.port1.close();
									resolve(event.data?.conversationId === data.conversationId);
								};
								client.postMessage(
									{
										type: "tedix-push-visible",
										conversationId: data.conversationId,
									},
									[channel.port2],
								);
							}),
					),
			);
			if (visible.some(Boolean)) return;
			await self.registration.showNotification(data.title, {
				body: data.body,
				icon: "/icon-192.png",
				badge: "/icon-192.png",
				tag: data.tag,
				data: { url: notificationPath(data.url) },
			});
		})(),
	);
});
self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	event.waitUntil(
		(async () => {
			const url = new URL(
				notificationPath(event.notification.data?.url),
				self.location.origin,
			).href;
			const clients = await self.clients.matchAll({
				type: "window",
				includeUncontrolled: true,
			});
			const sameOriginClients = clients.filter(
				(client) => new URL(client.url).origin === self.location.origin,
			);
			const client =
				sameOriginClients.find(
					(candidate) =>
						candidate.focused || candidate.visibilityState === "visible",
				) ?? sameOriginClients[0];
			if (client) {
				try {
					await client.navigate(url);
					await client.focus();
				} catch {
					await self.clients.openWindow(url);
				}
			} else await self.clients.openWindow(url);
		})(),
	);
});
