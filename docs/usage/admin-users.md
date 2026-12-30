# Managing people and mailboxes

Add accounts, create mailboxes, share inboxes and add aliases. For administrators.

## Prerequisites

- No license is needed for account management or shared inboxes.

## Add a person

1. Open **Admin → Accounts → New account**.
2. Enter the username, domain, password and role.
3. Optional: add aliases, or turn on **Use all domains**.
4. Select **Create account**.
5. Send them the password privately.

At sign-in, people whose name is still their username, or who have no profile picture, must add both before the web app opens. Mail apps and API keys keep working.

## Create a mailbox

1. Open **Admin → Mailboxes → New mailbox**.
2. Choose **Personal inbox** or **Shared inbox**.
3. Enter the address and create it.

## Share an inbox

1. Open the shared mailbox's settings.
2. Under **Shared access**, choose an account and **Add user**.

> People added there can read, send, organize and manage that inbox's mail.

## Add an alias

In the mailbox settings:

| Type | Use |
| --- | --- |
| **Add alias** | Another address that delivers here and can send |
| **Generate masked address** | A random address that hides your name; turn it off to stop its mail |

## Manage accounts

| Task | Where on the account |
| --- | --- |
| Disable, or turn off Calendar or Drive | **Details** |
| Reset password (signs them out everywhere) | **Password** |
| Admin rights | **Permissions** |
| Add or remove inboxes | **Mailboxes** |
| Lost passkeys | **Create recovery link** (30 minutes, works once) |

## Delete

| Item | What happens |
| --- | --- |
| Account | Disabled at once, restorable for a set number of days, then **removed with all data**. You can first move Drive and calendar data to another account; mail does not move. |
| Mailbox | New mail is refused and its messages disappear from every inbox. **Cannot be undone.** |

The primary admin account and its primary mailbox cannot be deleted. To hand over, use **Transfer primary admin** under **Permissions**.

## Related

- [Backups](admin-backups.md)
- [Domains and providers](../providers.md)
