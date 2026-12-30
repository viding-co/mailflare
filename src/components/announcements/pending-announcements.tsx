"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { Alert, Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/design-system";
import type { PendingAnnouncement } from "@/lib/announcements/types";
import { formatAnnouncementTime, requestJson } from "./utils";

const REFETCH_AFTER_MS = 60_000;

/** Announcements the signed-in user has not closed or confirmed, one dialog at a time. */
export function PendingAnnouncements() {
	const { t } = useLanguage();
	const pathname = usePathname();
	const [queue, setQueue] = useState<PendingAnnouncement[]>([]);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// A list requested before an acknowledge finished can still contain that announcement.
	const closed = useRef(new Set<string>());

	useEffect(() => {
		let cancelled = false;
		let fetchedAt = 0;
		async function load() {
			if (Date.now() - fetchedAt < REFETCH_AFTER_MS) return;
			fetchedAt = Date.now();
			try {
				const data = await requestJson<{ announcements: PendingAnnouncement[] }>("/api/announcements/pending", "", { redirectOnUnauthorized: false });
				if (!cancelled) setQueue(data.announcements.filter((item) => !closed.current.has(item.id)));
			} catch {
				// Silent: the next focus asks again.
			}
		}
		void load();
		window.addEventListener("focus", load);
		return () => {
			cancelled = true;
			window.removeEventListener("focus", load);
		};
	}, []);

	// The email copy opens in a new tab; its dialog must not cover the attachments there.
	const current = queue.find((item) => pathname !== `/inbox/${item.messageId}`);
	if (!current) return null;
	const { id, requireAck } = current;

	async function acknowledge() {
		if (saving) return;
		setSaving(true);
		setError(null);
		try {
			await requestJson(`/api/announcements/${id}/acknowledge`, t("announcements.pending.failed"), { method: "POST" });
			closed.current.add(id);
			setQueue((items) => items.filter((item) => item.id !== id));
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : t("announcements.pending.failed"));
		} finally {
			setSaving(false);
		}
	}

	return (
		<Dialog open onOpenChange={(open) => { if (!open && !requireAck) void acknowledge(); }}>
			<DialogContent
				key={id}
				className="focus-visible:outline-none"
				showCloseButton={false}
				onEscapeKeyDown={(event) => { if (requireAck) event.preventDefault(); }}
				onInteractOutside={(event) => { if (requireAck) event.preventDefault(); }}
				// It can appear while someone is typing: an Enter meant for their text must not press the button.
				onOpenAutoFocus={(event) => { event.preventDefault(); (event.currentTarget as HTMLElement).focus(); }}
			>
				<DialogHeader>
					<DialogTitle className="break-words">{current.subject}</DialogTitle>
					<DialogDescription>{current.senderName} · {formatAnnouncementTime(current.sentAt)}</DialogDescription>
				</DialogHeader>
				<div className="space-y-4">
					<p className="whitespace-pre-wrap break-words text-sm text-fg-body">{current.body}</p>
					{current.attachmentCount > 0 && current.messageId && (
						<p className="text-sm">
							<a href={`/inbox/${current.messageId}`} target="_blank" rel="noopener" className="font-medium text-accent hover:underline">
								{t("announcements.pending.attachments", { count: current.attachmentCount })}
								<span className="sr-only"> ({t("common.opensInNewTab")})</span>
							</a>
						</p>
					)}
					{error && <Alert tone="danger" role="alert">{error}</Alert>}
					<div className="flex justify-end">
						<Button type="button" disabled={saving} onClick={() => void acknowledge()}>
							{saving ? t("common.saving") : requireAck ? t("announcements.pending.confirm") : t("navigation.close")}
						</Button>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
