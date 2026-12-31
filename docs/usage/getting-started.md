# Getting started

Set up your workspace after deploying Mailflare: admin account, domain and first mailbox.

## Prerequisites

- A [deployed Mailflare](../deployment.md#platforms).
- A domain that uses Cloudflare DNS.

## Set up your workspace

1. Open `/setup` on your Mailflare address and create the admin account.
2. On **Connect mail routing**, add your domain.
3. If asked about existing MX records, read the warning, then decide.
4. On **Create your first mailbox**, choose the address.
5. Select **Go to inbox**.
6. Send an email to the new address from another account.

> **Warning:** **Delete MX records and continue** removes your current mail records. Your previous mail provider stops receiving mail for the domain.

## Find your way around

| Place | Use it for |
| --- | --- |
| Apps menu | Inbox, Calendar, Drive, Contacts |
| Mailbox selector | Switch inbox |
| Account menu | Settings, Admin, add another account, sign out |
| Search (press `/`) | Find mail |
| Command palette (`⌘K`) | Jump to actions |

## Get notifications on your phone

Open Mailflare in the phone's browser and sign in. A screen walks you through it:

- **Android:** tap **Turn on notifications**, then **Allow**.
- **iPhone and iPad (iOS 16.4 or later):** add Mailflare to the Home Screen, open it from the new icon, sign in, then tap **Turn on notifications**.

You stay signed in as long as you open the app at least once every 30 days. After that, sign in again. Notifications need [Web Push](../deploy-cloudflare.md#web-push-notifications) on the server. Change your mind later under **Settings → Inbox**.

## Make it yours

| Setting | Where |
| --- | --- |
| Name, picture, recovery email, signature | **Settings → Account** |
| Language, time zone | **Settings → Account** |
| Light or dark theme, reading layout, conversations | **Settings → Inbox** |

Set a **recovery email**. Password reset needs it.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Domain check fails | Confirm the domain is on the Cloudflare account of your [`CF_TOKEN`](../deploy-cloudflare.md#1-create-cf_token) |
| Test email missing | [Inbound mail checklist](../troubleshooting.md#inbound-mail-is-not-arriving) |

## Next

- [Send email](email.md)
- [Add people](admin-users.md)
