import { inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { dispatchWebhooks } from "@/lib/email/webhooks";
import { ensureBookingUsername } from "./username";
import type { BookingAnswerLine } from "./create";
import type { BookingEventRecord } from "./types";

type BookingCreatedInput = {
	event: BookingEventRecord;
	guestName: string;
	guestEmail: string;
	guestEmails: string[];
	notes: string;
	answers: BookingAnswerLine[];
	/** The guest's own time zone; the event's when unknown. */
	guestTimeZone: string | null;
	startsAt: string;
	endsAt: string;
	calendarEventIds: string[];
	publicOrigin: string;
	source: "public_page" | "mcp";
};

/**
 * Tells the booking event owner's webhooks that a guest booked a meeting (webhooks are per account; co-hosts do not get it).
 * The data uses Calendly-style names. Never throws: a webhook problem must not change the booking response.
 */
export async function notifyBookingCreated(env: CloudflareEnv, input: BookingCreatedInput): Promise<void> {
	try {
		const { event } = input;
		const db = getDb(env);
		const people = await db.select({ id: users.id, email: users.email, name: users.name }).from(users).where(inArray(users.id, [event.userId, ...event.hostIds]));
		const owner = people.find((person) => person.id === event.userId);
		const username = await ensureBookingUsername(env, event.userId, owner?.email ?? "");
		const timezone = input.guestTimeZone ?? event.timeZone;
		const data = {
			name: input.guestName,
			email: input.guestEmail,
			start_time: input.startsAt,
			end_time: input.endsAt,
			timezone,
			invitee: { name: input.guestName, email: input.guestEmail, timezone },
			guests: input.guestEmails,
			questions_and_answers: [
				...input.answers.map(({ question, answer }) => ({ question, answer })),
				...(input.notes ? [{ question: "Notes", answer: input.notes }] : []),
			],
			event_type: {
				id: event.id,
				name: event.name,
				slug: event.slug,
				url: new URL(`/c/${encodeURIComponent(username)}/${event.slug}`, input.publicOrigin).toString(),
				duration_minutes: event.durationMinutes,
				location: event.location,
				timezone: event.timeZone,
			},
			owner: { id: event.userId, email: owner?.email ?? null, name: owner?.name ?? null },
			hosts: event.hostIds.map((id) => ({ id, name: people.find((person) => person.id === id)?.name ?? null })),
			calendar_event_ids: input.calendarEventIds,
			// Mailflare has no guest cancel or reschedule link.
			cancel_url: null,
			reschedule_url: null,
			source: input.source,
		};
		await dispatchWebhooks(env, event.userId, "booking.created", data);
	} catch (error) {
		console.error("Failed to send booking.created webhooks", error);
	}
}
