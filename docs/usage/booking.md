# Booking pages

Share a link so people can book a free time on your calendar. Guests need no account.

## Create a booking event

1. Open **Calendar → Bookings**.
2. Select **New event**. You can also start from a 15 or 30 minute template.
3. Set the **Meeting name**, **Link slug**, **Duration** and **Location**.
4. Choose **Available days** and **Times**.
5. Select **Create**, then **Turn on**.
6. Select **Copy link** and share it.

## What guests see

1. They pick a date and time.
2. They enter name and email, and optional guests and notes.
3. They answer your questions, if any.
4. They select **Schedule Event**.

The meeting appears on your calendar. The guest who booked gets a confirmation email with a calendar file.

## Availability rules

- Only free times are offered.
- Bookable from 1 hour to 60 days ahead.
- Times use the time zone shown in the event.

## Questions

In the editor, open **Questions** to ask guests more than name, email and notes. Add up to 10 questions; each is short text, long text or a phone number, and can be required. Reorder them with the arrows. Answers go into the meeting description (`Label: answer`) and the webhook. Through MCP, pass `questions` to `create_booking_event` or `update_booking_event` (it replaces the list) and `answers` by question id to `book_booking_slot`.

## Webhook

Each booking sends a `booking.created` event to your own webhooks (**Settings → Webhooks**), including the guest, time, answers and notes, in Calendly-style fields. Co-hosts do not get it unless it is their own event. See [Security](../security.md#webhooks).

## Customize

| To | Do this |
| --- | --- |
| Change the email | Edit **Confirmation email**; empty fields use the default |
| Add co-hosts (admins) | **Add a host**; times must suit everyone. Up to 20 hosts. |
| Pause bookings | **Turn off** |
| Change your username in the link | Ask an admin |

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "This meeting is unavailable" | Turn the event on |
| No times offered | Check days, times and your calendar |

## Related

- [Calendar](calendar.md)
