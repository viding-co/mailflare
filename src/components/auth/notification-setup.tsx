"use client";

import { useState } from "react";
import { BellRing, LoaderCircle } from "@/components/icons";
import { AuthShell } from "@/components/auth/auth-shell";
import { useLanguage } from "@/components/language-provider";
import { Alert, Button } from "@/design-system";
import { enablePushNotifications, snoozeNotificationSetup } from "@/lib/push/client";
import type { NotificationStep } from "@/lib/push/setup";

/** Apple's Share symbol: people look for this shape. */
function AppleShareIcon() {
	return (
		<svg viewBox="0 0 24 24" className="inline h-6 w-6 align-text-bottom text-accent" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
			<path d="M12 15V3m0 0L8.5 6.5M12 3l3.5 3.5M8 10H6v11h12V10h-2" />
		</svg>
	);
}

/** Shown after sign-in on a phone that does not get new-mail notifications yet. */
export function NotificationSetup({ step, onDone }: { step: NotificationStep; onDone: () => void }) {
	const { t } = useLanguage();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function enable() {
		setSaving(true);
		setError(null);
		try {
			await enablePushNotifications();
			onDone();
		} catch {
			setError(t(Notification.permission === "denied" ? "settings.push.blocked" : "settings.push.updateFailed"));
		} finally {
			setSaving(false);
		}
	}

	function later() {
		snoozeNotificationSetup();
		onDone();
	}

	const steps = [
		<>{t("notificationSetup.share")} <AppleShareIcon /><span className="block text-sm text-fg-muted">{t("notificationSetup.shareHint")}</span></>,
		t("notificationSetup.addToHome"),
		t("notificationSetup.openIcon"),
	];
	return (
		<AuthShell
			icon={BellRing}
			title={t(step === "install" ? "notificationSetup.installTitle" : "notificationSetup.title")}
			description={t(step === "install" ? "notificationSetup.installDescription" : "notificationSetup.description")}
		>
			<div className="space-y-5">
				{step === "install" ? (
					<ol className="space-y-4">
						{steps.map((text, index) => (
							<li key={index} className="flex gap-3">
								<span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent text-sm font-semibold text-on-fill" aria-hidden="true">{index + 1}</span>
								<span className="pt-0.5">{text}</span>
							</li>
						))}
					</ol>
				) : (
					<Button type="button" size="lg" className="w-full" disabled={saving} onClick={() => void enable()}>
						{saving ? <LoaderCircle className="h-5 w-5 animate-spin" /> : <BellRing className="h-5 w-5" />}
						{t("notificationSetup.enable")}
					</Button>
				)}
				{step === "ask" && <p className="text-sm text-fg-muted">{t("notificationSetup.allowHint")}</p>}
				{error && <Alert tone="danger" role="alert">{error}</Alert>}
				<Button type="button" variant="ghost" className="w-full" disabled={saving} onClick={later}>{t("notificationSetup.later")}</Button>
			</div>
		</AuthShell>
	);
}
