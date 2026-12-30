"use client";

import { useEffect, useState } from "react";
import { formatAnnouncementTime, requestJson } from "@/components/announcements/utils";
import { useLanguage } from "@/components/language-provider";
import { Alert, Badge, Button, confirmDestructive, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, SectionHeading, SkeletonRows } from "@/design-system";
import type { AnnouncementDetail } from "@/lib/announcements/types";
import { announcementStatusText } from "./utils";

export function AnnouncementDetailDialog({ id, onClose, onCancelled }: { id: string; onClose: () => void; onCancelled: () => void }) {
	const { t } = useLanguage();
	const [announcement, setAnnouncement] = useState<AnnouncementDetail | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [cancelling, setCancelling] = useState(false);
	const [version, setVersion] = useState(0);

	useEffect(() => {
		requestJson<{ announcement: AnnouncementDetail }>(`/api/announcements/${id}`, t("announcements.loadFailed"))
			.then((data) => setAnnouncement(data.announcement))
			.catch((failure) => setError(failure instanceof Error ? failure.message : t("announcements.loadFailed")));
	}, [id, version, t]);

	async function cancel() {
		if (!(await confirmDestructive({ message: t("announcements.confirmCancel"), confirmLabel: t("announcements.cancelAnnouncement"), cancelLabel: t("announcements.keep") }))) return;
		setCancelling(true);
		setError(null);
		try {
			await requestJson(`/api/announcements/${id}`, t("announcements.cancelFailed"), { method: "DELETE" });
			onCancelled();
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : t("announcements.cancelFailed"));
			setCancelling(false);
			// It may have started sending meanwhile; show what it is now.
			setVersion((current) => current + 1);
		}
	}

	const recipients = announcement && [...announcement.recipients].sort((a, b) => Number(a.read) - Number(b.read) || a.name.localeCompare(b.name));

	return (
		<Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
			<DialogContent className="w-[min(640px,calc(100vw-32px))]">
				<DialogHeader>
					<DialogTitle className="break-words pr-8">{announcement?.subject ?? t("admin.nav.announcements")}</DialogTitle>
					<DialogDescription>{announcement ? `${announcement.senderName} · ${announcementStatusText(announcement, t)}` : t("common.loading")}</DialogDescription>
				</DialogHeader>
				<div className="space-y-4">
					{error && <Alert tone="danger" role="alert">{error}</Alert>}
					{!announcement && !error && <SkeletonRows count={3} compact />}
					{announcement && <p className="whitespace-pre-wrap break-words text-sm text-fg-body">{announcement.body}</p>}
					{recipients && recipients.length > 0 && (
						<div className="space-y-2">
							<SectionHeading level={3} title={t("announcements.recipients")} />
							<ul className="divide-y divide-line-subtle">
								{recipients.map((recipient) => (
									<li key={recipient.userId} className="flex items-center justify-between gap-3 py-2 text-sm">
										<span className="min-w-0">
											<span className="block truncate text-fg">{recipient.name}</span>
											<span className="block truncate text-fg-muted">{recipient.email}</span>
										</span>
										{announcement?.status !== "scheduled" && (
											<span className="flex shrink-0 flex-col items-end gap-1">
												<Badge variant={recipient.read ? "success" : "secondary"}>{recipient.read ? t("announcements.read") : t("announcements.notRead")}</Badge>
												{announcement?.requireAck && recipient.acknowledgedAt && (
													<span className="text-xs text-fg-muted">{t("announcements.confirmedAt", { time: formatAnnouncementTime(recipient.acknowledgedAt) })}</span>
												)}
											</span>
										)}
									</li>
								))}
							</ul>
						</div>
					)}
					{announcement?.status === "scheduled" && (
						<div className="flex justify-end">
							<Button type="button" variant="destructive" disabled={cancelling} onClick={() => void cancel()}>{t("announcements.cancelAnnouncement")}</Button>
						</div>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}
