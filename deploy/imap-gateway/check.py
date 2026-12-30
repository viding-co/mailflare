"""Compares one mailbox over the live IMAP gateway with Mailflare's own JMAP answers. Changes nothing.

Usage: python3 check.py FILE [previous.json]
FILE holds `address=` and `password=` lines. The UIDs are saved next to it; pass that file on a later
run (for example after a restart) to prove that no message changed its number.
"""
import base64, imaplib, json, os, re, smtplib, ssl, sys, urllib.request
from email import message_from_bytes, policy

JMAP, HOST = "https://inbox.viding.co", "mail.viding.co"
config = dict(line.strip().split("=", 1) for line in open(sys.argv[1]) if "=" in line)
address, password = config["address"].strip().lower(), re.sub(r"[\s-]", "", config["password"])
context = ssl.create_default_context()


def http(path, body=None):
    request = urllib.request.Request(JMAP + path, json.dumps(body).encode() if body else None, {
        "Authorization": "Bearer " + password, "Content-Type": "application/json", "User-Agent": "imap-gateway-check"})
    return urllib.request.urlopen(request, timeout=60).read()


account = json.loads(http("/jmap/session"))["primaryAccounts"]["urn:ietf:params:jmap:mail"]


def jmap(method, **args):
    body = {"using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], "methodCalls": [[method, {"accountId": account, **args}, "0"]]}
    name, answer, _ = json.loads(http("/jmap/api", body))["methodResponses"][0]
    assert name == method, answer
    return answer


boxes = jmap("Mailbox/get", ids=None)["list"]
top = next(b for b in boxes if not b["parentId"] and re.sub(r".*<|>$", "", b["name"]).lower() == address)
imap = imaplib.IMAP4_SSL(HOST, 993, ssl_context=context, timeout=120)
imap.login(address, password)
failures, numbers = [], {}
for box in (b for b in boxes if b["parentId"] == top["id"]):
    ids = []
    while page := jmap("Email/query", filter={"inMailbox": box["id"]}, sort=[{"property": "receivedAt", "isAscending": True}], position=len(ids), limit=200)["ids"]:
        ids += page
    expected = []
    for start in range(0, len(ids), 200):
        part = {e["id"]: e for e in jmap("Email/get", ids=ids[start:start + 200], properties=["subject", "keywords", "attachments", "messageId"])["list"]}
        expected += [part[i] for i in ids[start:start + 200]]
    name = "INBOX" if box["role"] == "inbox" else box["name"].replace("/", "_")
    wire = name.replace("&", "&-") if name.isascii() else name.encode("utf-7").decode().replace("+", "&")
    status, data = imap.select(f'"{wire}"', readonly=True)
    if status != "OK":
        failures.append(f"{name}: cannot open")
        continue
    validity = imap.response("UIDVALIDITY")[1][0].decode()
    got, attachments = [], 0
    for uid in imap.uid("SEARCH", None, "ALL")[1][0].split():
        answer = imap.uid("FETCH", uid, "(FLAGS RFC822.SIZE BODY.PEEK[])")[1]
        raw = answer[0][1]
        meta = answer[0][0] + (answer[1] if isinstance(answer[1], bytes) else b"")
        size = int(re.search(rb"RFC822\.SIZE (\d+)", meta)[1])
        if size != len(raw):
            failures.append(f"{name} {uid.decode()}: size {size}, received {len(raw)}")
        message = message_from_bytes(raw, policy=policy.default)
        files = sum(1 for p in message.walk() if p.get_filename())
        attachments += files
        got.append((" ".join(str(message["subject"] or "").split()), b"\\Seen" in meta, files))
        numbers[f"{name}/{validity}/{uid.decode()}"] = [str(message["message-id"]), str(message["date"]), len(raw)]
    want = [(" ".join((e["subject"] or "").split()), bool(e["keywords"].get("$seen")), sum(1 for a in e["attachments"] if a["name"])) for e in expected]
    missing = sum(1 for item in set(want) if want.count(item) != got.count(item)) + sum(1 for item in set(got) if item not in want)
    if missing:
        failures.append(f"{name}: {missing} messages differ in subject, read state or attachments")
    print(f"{name}: Mailflare {len(want)}, IMAP {len(got)}, attachments {sum(w[2] for w in want)}/{attachments}")
print("write refused after EXAMINE:", imap.select("INBOX", readonly=True)[0] == "OK" and imap.store("1", "+FLAGS", r"(\Seen)")[0] == "NO")
imap.logout()

with smtplib.SMTP_SSL(HOST, 465, context=context, timeout=60) as smtp:
    smtp.login(address, password)
with smtplib.SMTP(HOST, 587, timeout=60) as smtp:
    smtp.starttls(context=context)
    smtp.login(address, password)
print("smtp login ok on 465 and 587")

if len(sys.argv) > 2:
    before = json.load(open(sys.argv[2]))
    changed = [key for key in before if key in numbers and numbers[key] != before[key]]
    print(f"UIDs: {len(before)} before, {len(numbers)} now, {len(before.keys() & numbers.keys())} kept, {len(changed)} changed meaning")
    if changed:
        failures.append("a UID now names another message")
with open(sys.argv[1] + ".uids.json", "w") as out:
    json.dump(numbers, out)
print("\n".join(failures) or "PASS")
sys.exit(bool(failures))
