"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { fetchSessionInfo, peekSessionInfo, type SessionInfo } from "@/hooks/use-current-user";
import type { AuthGuardProps } from "./auth-guard-types";
import { NotificationSetup } from "./notification-setup";
import { ProfileSetup } from "./profile-setup";
import { PendingAnnouncements } from "@/components/announcements/pending-announcements";
import { LoadingTransition } from "@/components/loading-transition";
import { finishNotificationSetup, getNotificationStep } from "@/lib/push/client";
import type { NotificationStep } from "@/lib/push/setup";
import { saveUserTimeZonePreference } from "@/lib/time/client";

export function AuthGuard({ children, mode = "protected", requireMailbox, requireRole, requirePrimary, requireFeature, allowAuthenticated }: AuthGuardProps) {
	const pathname = usePathname();
	const router = useRouter();
	const [authorized, setAuthorized] = useState(mode === "public");
	const [incompleteUser, setIncompleteUser] = useState<SessionInfo["user"]>(null);
	const [notificationStep, setNotificationStep] = useState<NotificationStep | null>(null);

	useEffect(() => {
		let cancelled = false;

		async function checkSession() {
			try {
				// Login pages and onboarding change the answer, so only a finished setup is reused across navigations.
				const cached = mode === "protected" ? peekSessionInfo() : null;
				const response = cached && cached.isSetup !== false && cached.hasMailboxes !== false
					? cached
					: await fetchSessionInfo({ fresh: true });
				if (cancelled) return;
				if (!response) {
					setAuthorized(true);
					return;
				}

				if (response.status !== 200) {
					if (mode === "protected" && response.status === 401) router.replace("/login");
					else setAuthorized(true);
					return;
				}

				const data = response;
				if (data.user?.id) saveUserTimeZonePreference(data.user.id, data.user.timeZone ?? null);
				if (mode === "public") {
					if (!allowAuthenticated) router.replace("/inbox");
					return;
				}

				if (requireMailbox && data.hasMailboxes === false && data.user?.role === "admin" && data.isSetup === false && pathname !== "/setup") {
					router.replace("/setup");
					return;
				}

				if (pathname === "/setup" && data.isSetup === true) {
					router.replace("/inbox");
					return;
				}

				if (requireRole && data.user?.role !== requireRole) {
					router.replace("/inbox");
					return;
				}

				if (requirePrimary && !data.user?.isPrimaryAdmin) {
					router.replace("/admin");
					return;
				}

				if ((requireFeature === "calendar" && data.user?.calendarEnabled === false)
					|| (requireFeature === "drive" && data.user?.driveEnabled === false)) {
					router.replace("/inbox");
					return;
				}

				// Connecting the first domain comes before the profile.
				setIncompleteUser(pathname !== "/setup" && data.user?.missingProfile.length ? data.user : null);
				setAuthorized(true);
			} catch {
				if (!cancelled) setAuthorized(true);
			}
		}

		void checkSession();

		return () => {
			cancelled = true;
		};
	}, [mode, pathname, requireMailbox, requireRole, requirePrimary, requireFeature, allowAuthenticated, router]);

	const inApp = mode === "protected" && authorized && !incompleteUser && pathname !== "/setup";
	useEffect(() => {
		const userId = inApp ? peekSessionInfo()?.user?.id : null;
		if (!userId) return;
		let cancelled = false;
		void getNotificationStep(userId).then((step) => { if (!cancelled) setNotificationStep(step); });
		return () => { cancelled = true; };
	}, [inApp]);

	useEffect(() => {
		const refreshTimeZone = (event: StorageEvent) => {
			if (event.key === "mailflare-user-time-zone") window.location.reload();
		};
		window.addEventListener("storage", refreshTimeZone);
		return () => window.removeEventListener("storage", refreshTimeZone);
	}, []);

	if (mode === "public") return <>{children}</>;
	if (incompleteUser) return <ProfileSetup user={incompleteUser} onDone={() => setIncompleteUser(null)} />;
	if (inApp && notificationStep) {
		return <NotificationSetup step={notificationStep} onDone={() => { finishNotificationSetup(); setNotificationStep(null); }} />;
	}
	return (
		<>
			<LoadingTransition ready={authorized}>{children}</LoadingTransition>
			{inApp && <PendingAnnouncements />}
		</>
	);
}
