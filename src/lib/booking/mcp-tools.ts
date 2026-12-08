import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { bookingEvents, users } from "@/db/schema";
import { isUniqueConstraintError } from "@/lib/database-errors";
import { newId } from "@/lib/ids";
import { isValidTimeZone, normalizeTimeZone } from "@/lib/time/utils";
import { availableBookingSlots } from "@/lib/booking/availability";
import { sendBookingConfirmation } from "@/lib/booking/confirmation";
import { notifyBookingCreated } from "@/lib/booking/webhook";
import { createBookedCalendarEvents } from "@/lib/booking/create";
import { parseBookingHostIds } from "@/lib/booking/hosts";
import { ensureBookingUsername } from "@/lib/booking/username";
import { checkBookingAnswers, parseBookingEventInput, parseBookingQuestions, parseBookingTimeRanges, parseBookingWeekdays } from "@/lib/booking/utils";
import type { BookingEventRecord, BookingToolContext, BookingToolName } from "./types";

const id = z.string().min(1).max(160);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const email = z.string().trim().toLowerCase().max(254).regex(/^\S+@\S+\.\S+$/);
const fields = {
	name: z.string().trim().min(1).max(120),
	slug: z.string().max(80).describe("Lowercase letters, digits and dashes; used in the public link. Defaults to the name."),
	description: z.string().max(2000),
	location: z.string().max(240),
	durationMinutes: z.number().int().min(5).max(480),
	weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7).describe("Bookable days, 0 = Sunday to 6 = Saturday"),
	timeRanges: z.array(z.object({ startTime: time, endTime: time })).min(1).max(12).describe("Bookable local times, on a 15-minute grid, e.g. [{ startTime: \"09:00\", endTime: \"12:00\" }]"),
	timeZone: z.string().max(80).describe("IANA time zone of the times, e.g. Asia/Jakarta"),
	color: z.string().max(30),
	enabled: z.boolean().describe("Whether guests can book it on the public page"),
	questions: z.array(z.object({ id: z.string().regex(/^[a-z0-9_-]{1,40}$/).optional().describe("Lowercase letters, digits, dashes and underscores; generated when omitted"), label: z.string().trim().min(1).max(200), type: z.enum(["short_text", "long_text", "phone"]), required: z.boolean().default(false) })).max(10).describe("What the guest is asked besides name, email and notes, in order. Replaces the current list."),
};

export const bookingToolSchemas = {
	list_booking_events: z.object({}),
	get_booking_slots: z.object({ eventId: id, days: z.number().int().min(1).max(60).default(14), limit: z.number().int().min(1).max(200).default(50) }),
	create_booking_event: z.object({ name: fields.name, durationMinutes: fields.durationMinutes, weekdays: fields.weekdays, timeRanges: fields.timeRanges, slug: fields.slug.optional(), description: fields.description.optional(), location: fields.location.optional(), timeZone: fields.timeZone.optional(), color: fields.color.optional(), questions: fields.questions.optional(), enabled: fields.enabled.default(false) }),
	update_booking_event: z.object({ eventId: id, name: fields.name.optional(), slug: fields.slug.optional(), description: fields.description.optional(), location: fields.location.optional(), durationMinutes: fields.durationMinutes.optional(), weekdays: fields.weekdays.optional(), timeRanges: fields.timeRanges.optional(), timeZone: fields.timeZone.optional(), color: fields.color.optional(), questions: fields.questions.optional(), enabled: fields.enabled.optional() }),
	delete_booking_event: z.object({ eventId: id }),
	book_booking_slot: z.object({ eventId: id, startsAt: z.string().datetime({ offset: true }).describe("A startsAt returned by get_booking_slots"), guestName: z.string().trim().min(1).max(120), guestEmail: email, guestEmails: z.array(email).max(20).optional().describe("Other people to invite"), notes: z.string().trim().max(2000).optional(), answers: z.record(z.string(), z.string()).optional().describe("Answers to the event's questions, by question id (see list_booking_events)"), guestTimeZone: z.string().max(80).refine(isValidTimeZone, "Use an IANA time zone, e.g. Asia/Jakarta").optional().describe("The guest's time zone; defaults to the event's") }),
} as const;

export const bookingToolDescriptions: Record<BookingToolName, string> = {
	list_booking_events: "List the user's booking events (meeting types guests can book on a public page) with their availability and public links.",
	get_booking_slots: "List open times of one of the user's booking events, the same times its public page offers (1 hour to 60 days ahead, only when every host is free).",
	create_booking_event: "Create a booking event. It is off unless enabled is true. Returns the event and its public link.",
	update_booking_event: "Change fields of one of the user's booking events; omitted fields keep their value. Set enabled to turn it on or off.",
	delete_booking_event: "Delete one of the user's booking events. Meetings already booked stay on the calendar.",
	book_booking_slot: "Book an open time of one of the user's enabled booking events for a guest, as the public page does: the meeting is added to every host's calendar and the guest gets a confirmation email from the owner's mailbox.",
};

export const BOOKING_TOOL_NAMES = Object.keys(bookingToolSchemas) as BookingToolName[];
export const bookingToolScope = (name: BookingToolName) => name === "list_booking_events" || name === "get_booking_slots" ? "mcp:calendar-read" : "mcp:calendar-write";

type BookingEventRow = typeof bookingEvents.$inferSelect;

function toRecord(row: BookingEventRow): BookingEventRecord {
	return { ...row, hostIds: parseBookingHostIds(row.hostIds, row.userId), weekdays: parseBookingWeekdays(row.weekdays), questions: parseBookingQuestions(row.questions), timeRanges: parseBookingTimeRanges(row.timeRanges, { startTime: row.startTime, endTime: row.endTime }) };
}

async function ownEvent(context: BookingToolContext, eventId: string): Promise<BookingEventRecord> {
	const [row] = await getDb(context.env).select().from(bookingEvents).where(and(eq(bookingEvents.id, eventId), eq(bookingEvents.userId, context.user.id))).limit(1);
	if (!row) throw new Error("Booking event not found");
	return toRecord(row);
}

async function slugTaken(context: BookingToolContext, slug: string, exceptId?: string) {
	const [taken] = await getDb(context.env).select({ id: bookingEvents.id }).from(bookingEvents).where(and(eq(bookingEvents.userId, context.user.id), eq(bookingEvents.slug, slug))).limit(1);
	return !!taken && taken.id !== exceptId;
}

const invalidEvent = "Enter valid booking details: a name, a slug of lowercase letters, digits and dashes, 5-480 minutes, at least one weekday, non-overlapping time ranges on a 15-minute grid that fit the duration, a valid time zone, and at most 10 questions with unique ids, a label and a type.";

export async function runBookingTool(context: BookingToolContext, name: BookingToolName, rawInput: unknown): Promise<unknown> {
	if (!context.user.calendarEnabled) throw new Error("Calendar is disabled for this account");
	const db = getDb(context.env);
	const username = await ensureBookingUsername(context.env, context.user.id, context.user.email);
	const view = (event: BookingEventRecord) => ({ ...event, publicUrl: new URL(`/c/${encodeURIComponent(username)}/${event.slug}`, context.origin).toString() });

	if (name === "list_booking_events") {
		const rows = await db.select().from(bookingEvents).where(eq(bookingEvents.userId, context.user.id)).orderBy(bookingEvents.createdAt);
		return { username, pageUrl: new URL(`/c/${encodeURIComponent(username)}`, context.origin).toString(), events: rows.map((row) => view(toRecord(row))) };
	}
	if (name === "get_booking_slots") {
		const input = bookingToolSchemas.get_booking_slots.parse(rawInput);
		const event = await ownEvent(context, input.eventId);
		const slots = await availableBookingSlots(context.env, event, input.days);
		return { eventId: event.id, enabled: event.enabled, timeZone: event.timeZone, slots: slots.slice(0, input.limit), truncated: slots.length > input.limit };
	}
	if (name === "create_booking_event") {
		const input = bookingToolSchemas.create_booking_event.parse(rawInput);
		const parsed = parseBookingEventInput({ ...input, timeZone: input.timeZone ?? normalizeTimeZone(context.user.timeZone) });
		if (!parsed) throw new Error(invalidEvent);
		if (await slugTaken(context, parsed.slug)) throw new Error("This event link is already in use.");
		try {
			// Co-hosts are managed in the app; an event created here has the owner as its only host.
			const [row] = await db.insert(bookingEvents).values({ ...parsed, id: newId("book"), userId: context.user.id, hostIds: JSON.stringify([context.user.id]), weekdays: JSON.stringify(parsed.weekdays), timeRanges: JSON.stringify(parsed.timeRanges), questions: JSON.stringify(parsed.questions) }).returning();
			return { event: view(toRecord(row)) };
		} catch (error) {
			if (isUniqueConstraintError(error)) throw new Error("This event link is already in use.");
			throw error;
		}
	}
	if (name === "update_booking_event") {
		const { eventId, ...changes } = bookingToolSchemas.update_booking_event.parse(rawInput);
		const current = await ownEvent(context, eventId);
		const parsed = parseBookingEventInput({ ...current, ...changes, hostIds: [] });
		if (!parsed) throw new Error(invalidEvent);
		if (await slugTaken(context, parsed.slug, eventId)) throw new Error("This event link is already in use.");
		// parseBookingEventInput got no hosts only to validate the other fields; the stored hosts are kept.
		try {
			const [row] = await db.update(bookingEvents).set({ ...parsed, hostIds: JSON.stringify(current.hostIds), weekdays: JSON.stringify(parsed.weekdays), timeRanges: JSON.stringify(parsed.timeRanges), questions: JSON.stringify(parsed.questions), updatedAt: new Date() }).where(and(eq(bookingEvents.id, eventId), eq(bookingEvents.userId, context.user.id))).returning();
			if (!row) throw new Error("Booking event not found");
			return { event: view(toRecord(row)) };
		} catch (error) {
			if (isUniqueConstraintError(error)) throw new Error("This event link is already in use.");
			throw error;
		}
	}
	if (name === "delete_booking_event") {
		const { eventId } = bookingToolSchemas.delete_booking_event.parse(rawInput);
		const [row] = await db.delete(bookingEvents).where(and(eq(bookingEvents.id, eventId), eq(bookingEvents.userId, context.user.id))).returning({ id: bookingEvents.id });
		if (!row) throw new Error("Booking event not found");
		return { eventId, deleted: true };
	}
	const input = bookingToolSchemas.book_booking_slot.parse(rawInput);
	const event = await ownEvent(context, input.eventId);
	if (!event.enabled) throw new Error("This booking event is off. Turn it on with update_booking_event first.");
	const hosts = await db.select({ id: users.id, name: users.name }).from(users).where(and(inArray(users.id, event.hostIds), eq(users.disabled, false), eq(users.calendarEnabled, true)));
	if (hosts.length !== event.hostIds.length) throw new Error("A host of this booking event is unavailable.");
	const startsAt = new Date(input.startsAt).toISOString();
	const slot = (await availableBookingSlots(context.env, event, 60)).find((item) => item.startsAt === startsAt);
	const guestEmails = [...new Set((input.guestEmails ?? []).filter((address) => address !== input.guestEmail))];
	const notes = input.notes ?? "";
	const checked = checkBookingAnswers(event.questions, input.answers);
	if ("error" in checked) throw new Error(checked.error);
	const answers = checked.answered.map(({ question, answer }) => ({ question: question.label, answer }));
	const calendarEventIds = slot ? await createBookedCalendarEvents(context.env, event, input.guestName, input.guestEmail, slot.startsAt, slot.endsAt, guestEmails, notes, answers) : null;
	if (!slot || !calendarEventIds) {
		throw new Error("That time is not available. Use get_booking_slots for open times.");
	}
	const hostName = event.hostIds.map((hostId) => hosts.find((host) => host.id === hostId)?.name).join(", ");
	const confirmationSent = await sendBookingConfirmation(context.env, { event, hostName, guestName: input.guestName, guestEmail: input.guestEmail, notes, startsAt: slot.startsAt, endsAt: slot.endsAt, publicOrigin: context.origin });
	await notifyBookingCreated(context.env, { event, guestName: input.guestName, guestEmail: input.guestEmail, guestEmails, notes, answers, guestTimeZone: input.guestTimeZone ?? null, startsAt: slot.startsAt, endsAt: slot.endsAt, calendarEventIds, publicOrigin: context.origin, source: "mcp" });
	return { booked: true, eventId: event.id, startsAt: slot.startsAt, endsAt: slot.endsAt, confirmationSent };
}
