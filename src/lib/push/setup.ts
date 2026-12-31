export type NotificationStep = "install" | "ask";

type Device = {
	userAgent: string;
	maxTouchPoints: number;
	/** iPhone and iPad only offer push to apps on the Home Screen. */
	supportsPush: boolean;
	permission: NotificationPermission | "unsupported";
	snoozed: boolean;
};

/** What a phone or tablet still has to do before it can show new mail. Computers are left to Settings. */
export function nextNotificationStep({ userAgent, maxTouchPoints, supportsPush, permission, snoozed }: Device): NotificationStep | null {
	if (snoozed) return null;
	// iPads call themselves a Mac.
	const isApple = /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
	if (!isApple && !/Android/.test(userAgent)) return null;
	if (supportsPush) return permission === "denied" ? null : "ask";
	if (!isApple) return null;
	// Home Screen apps get push since iOS 16.4.
	const version = userAgent.match(/ OS (\d+)_(\d+)/);
	return version && Number(version[1]) * 100 + Number(version[2]) < 1604 ? null : "install";
}
