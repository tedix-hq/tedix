const PREVIEW_LIMIT = 4000;

export const confirmPortableWrite = (root, tool, preview, signal) =>
	new Promise((resolve) => {
		if (
			signal?.aborted ||
			root.querySelector("[data-tedix-portable-confirmation]")
		)
			return resolve(false);
		const dialog = document.createElement("dialog");
		dialog.dataset.tedixPortableConfirmation = "";
		dialog.innerHTML =
			"<strong></strong><pre></pre><form method=dialog><button value=no>Cancel</button><button value=yes></button></form>";
		const [title, summary, cancel, confirm] =
			dialog.querySelectorAll("strong,pre,button");
		title.textContent = tool.action.confirmationTitle;
		dialog.setAttribute("aria-label", tool.action.confirmationTitle);
		const serialized = JSON.stringify(preview, null, 2);
		summary.textContent = serialized.slice(0, PREVIEW_LIMIT);
		if (serialized.length > PREVIEW_LIMIT) {
			const notice = document.createElement("p");
			notice.id = "tedix-portable-confirmation-notice";
			notice.textContent =
				"This preview is cut off. It shows only the first 4,000 characters, but the action uses the full content.";
			summary.after(notice);
			dialog.setAttribute("aria-describedby", notice.id);
		}
		confirm.textContent = tool.action.confirmationLabel;
		let settled = false;
		const finish = (accepted) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", abort);
			dialog.remove();
			resolve(accepted);
		};
		const abort = () => finish(false);
		dialog.addEventListener(
			"close",
			() => finish(!signal?.aborted && dialog.returnValue === "yes"),
			{ once: true },
		);
		signal?.addEventListener("abort", abort, { once: true });
		root.append(dialog);
		dialog.showModal();
		cancel.focus();
	});
