# IMAP and SMTP gateway

Lets Gmail, Apple Mail, Outlook and other mail apps use a Mailflare mailbox. It translates IMAP and SMTP to
Mailflare's JMAP API. Mail stays in Mailflare; the gateway keeps only IMAP message numbers (in `/data`) and a
cache.

| | Server | Port | Security |
| --- | --- | --- | --- |
| Incoming (IMAP) | `mail.viding.co` | 993 | SSL/TLS |
| Outgoing (SMTP) | `mail.viding.co` | 465, or 587 | SSL/TLS, or STARTTLS |

The username is the full address. The password is an app password with **JMAP** ticked, from **Settings → App
passwords**.

## Run

Build the `Dockerfile` here and publish ports 993, 465 and 587. **Keep `/data`:** without it every mail app
downloads its mail again.

| Variable | Purpose |
| --- | --- |
| `MAILFLARE_URL` | Mailflare's address |
| `HOSTNAME_PUBLIC` | Host name in the SMTP greeting |
| `TLS_CERT_FILE`, `TLS_KEY_FILE` | Certificate and key; replaced files are picked up without a restart |

On Easypanel, mount the folder `/etc/easypanel/traefik/dump/<host>`, not the files in it. Easypanel refreshes it
hourly, so the certificate renews itself as long as the service keeps a domain for that host on port 8080.

## Behaviour to know

- Deleting moves mail to Trash. Deleting from Trash or Drafts is final.
- Copying moves, because Mailflare keeps a message in one folder.
- Messages can be 10 MB at most, which is about 7 MB of attachments.
- New mail shows up within 15 seconds.
- Folders cannot be created, renamed or removed from a mail app, and "answered" marks are not kept.

## Test

`go test -race ./...` runs against a fake Mailflare. `python3 check.py FILE` compares a live mailbox with
Mailflare and changes nothing.
