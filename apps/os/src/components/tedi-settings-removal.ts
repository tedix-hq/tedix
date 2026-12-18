import { useState } from "react";

type RemovalTarget = { id: string; name: string };

export function useTediSettingsRemoval(mutation: {
	isPending: boolean;
	mutate: (id: string, options: { onSettled: () => void }) => void;
}) {
	const [target, setTarget] = useState<RemovalTarget | null>(null);
	const [open, setOpen] = useState(false);

	return {
		target,
		askRemoval: (target: RemovalTarget) => {
			setTarget(target);
			setOpen(true);
		},
		dialogProps: {
			open,
			onOpenChange: setOpen,
			destructive: true,
			isPending: mutation.isPending,
			onConfirm: () => {
				if (target) {
					mutation.mutate(target.id, { onSettled: () => setOpen(false) });
				}
			},
		},
	};
}
