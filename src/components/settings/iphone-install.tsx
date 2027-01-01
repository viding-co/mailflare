"use client";

import { useState } from "react";
import { Smartphone } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { Alert, Button } from "@/design-system";
import { ClientRequestError } from "@/lib/http/client-error";
import { createAppPassword, requestIphoneProfile, revokeAppPassword } from "./app-passwords-utils";
import { useSecurityStatus } from "./security-status-store";
import { StepUpDialog } from "./step-up-dialog";

/** iPadOS calls itself a Mac, but no Mac has a touch screen. */
function isIphoneOrIpad(): boolean {
	return /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
}

/** Adds a mailbox to the iPhone's own Mail app: creates an app password and opens an Apple profile that contains it. */
export function IphoneInstall({ accounts, onCreated }: { accounts: string[]; onCreated: () => void }) {
	const { t } = useLanguage();
	const { mailboxes } = useSelectedMailbox();
	const { status } = useSecurityStatus();
	const [chosen, setChosen] = useState<{ id: string; email: string } | null>(null);
	const [confirming, setConfirming] = useState(false);
	const [profileUrl, setProfileUrl] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const offered = mailboxes
		.map((mailbox) => ({ id: mailbox.id, email: `${mailbox.localPart}@${mailbox.hostname}`.toLowerCase() }))
		.filter((mailbox) => accounts.includes(mailbox.email));
	if (!offered.length) return null;

	async function authorized(stepUpToken: string) {
		if (!chosen) return;
		setError(null);
		try {
			const made = await createAppPassword({ name: "iPhone", protocols: ["jmap"], mailboxIds: [chosen.id] }, stepUpToken);
			try {
				const url = await requestIphoneProfile(chosen.email, made.key);
				setProfileUrl(url);
				window.location.assign(url);
			} catch (err) {
				await revokeAppPassword(made.id).catch(() => undefined);
				throw err;
			} finally {
				onCreated();
			}
		} catch (err) {
			// A refused confirmation is the dialog's to explain.
			if (err instanceof ClientRequestError && err.code) throw err;
			setError(t("iphoneInstall.failed"));
		}
	}

	return (
		<section aria-labelledby="iphone-install-title" className="space-y-3 rounded-2xl bg-surface-muted p-4">
			<h2 id="iphone-install-title" className="text-sm font-semibold text-fg">{t("iphoneInstall.title")}</h2>
			{profileUrl ? (
				<>
					<ol className="list-decimal space-y-1 pl-5 text-sm text-fg">
						<li>{t("iphoneInstall.stepAllow")}</li>
						<li>{t("iphoneInstall.stepSettings")}</li>
						<li>{t("iphoneInstall.stepInstall")}</li>
					</ol>
					<p className="text-sm text-fg-muted">
						{t("iphoneInstall.deadline")} <a href={profileUrl} className="underline">{t("iphoneInstall.again")}</a>
					</p>
				</>
			) : (
				<>
					<p className="text-sm text-fg-muted">{t("iphoneInstall.description")}</p>
					{isIphoneOrIpad() ? (
						<>
							<p className="text-sm text-fg-muted">{t("iphoneInstall.where")}</p>
							{offered.map((mailbox) => (
								<Button key={mailbox.id} type="button" className="h-auto min-h-10 max-w-full whitespace-normal py-2 text-left" onClick={() => { setChosen(mailbox); setConfirming(true); }}>
									<Smartphone className="h-4 w-4 shrink-0" />
									<span className="min-w-0 wrap-anywhere">{t("iphoneInstall.install", { email: mailbox.email })}</span>
								</Button>
							))}
						</>
					) : (
						<p className="text-sm text-fg">{t("iphoneInstall.openOnPhone")}</p>
					)}
				</>
			)}
			{error && <Alert tone="danger" role="alert">{error}</Alert>}
			<StepUpDialog
				open={confirming}
				hasPassword={status?.passwordSet ?? false}
				hasPasskey={(status?.passkeys.length ?? 0) > 0}
				requireSecondFactor={status?.requireSecondFactor ?? false}
				totpEnabled={status?.totpEnabled ?? false}
				action="app_password.create"
				title={t("iphoneInstall.stepUpTitle")}
				description={t("iphoneInstall.stepUpDescription")}
				onOpenChange={setConfirming}
				onAuthorized={authorized}
			/>
		</section>
	);
}
