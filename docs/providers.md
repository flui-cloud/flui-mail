# Choosing a provider

Nothing in `@flui-cloud/mail` decides which providers are allowed to exist. Two
API drivers ship in the box, a generic SMTP relay covers everyone else, and
`MailProviderId` is an open union so a driver written outside this package names
itself.

This page is about picking one. It is not a compatibility list: no provider is
endorsed here, and none is required.

---

## What ships in the box

Three API drivers, chosen because they fit a self-hosted budget.

| driver | provider | may carry bulk | data residency |
| --- | --- | --- | --- |
| `ScalewayTemDriver` | Scaleway Transactional Email | no | `fr-par` by default, set via `region` |
| `ZeptoMailDriver` | Zoho ZeptoMail | no | the API host **is** the region — see below |
| `BrevoDriver` | Brevo | **yes** | France (OVH FR/DE) |

Free allowances and per-message prices change, so they are deliberately not
reproduced here. Read them from the provider's own pricing page.

No driver is privileged. Swapping one for another, or for the SMTP relay, is a
constructor argument rather than a migration.

### What each one can tell you afterwards

They differ far more here than in what they can send, and every driver states it
in `observability` rather than leaving a console to infer it from counts:

| driver | outcomes arrive | confirms delivery | reports complaints |
| --- | --- | --- | --- |
| `ScalewayTemDriver` | polling `GET /emails` | yes | yes (spam flag) |
| `BrevoDriver` | webhook, created over the API | yes | yes |
| `ZeptoMailDriver` | webhook, configured in Zoho's console | **no** | yes (feedback loop) |
| `SmtpDriver` | nothing after handover | **no** | **no** |

The two `no`s are not gaps to be closed later. "Delivered" is known only to
whoever spoke to the receiving server, and complaints arrive through feedback
loops enrolled per sending IP — with a shared relay, the relay is the enrolled
party, which is exactly why provider APIs can report them and a relay cannot.

### Brevo

The best-instrumented of the three, for reasons that are properties rather than
preferences: the DKIM selector is **declared** in `dns_records` rather than
guessed, webhooks are **created over the API** so connecting never means pasting
a URL into a console, and it is the only one whose terms permit a mailing list.

Two things it does not send, both handled in the driver rather than worked
around by a caller:

- **No sender address in webhook payloads.** The driver puts the envelope sender
  in `X-Mailin-custom`, the one field Brevo echoes back, because
  `DeliveryEvent.from` is the axis a control plane groups by.
- **No SMTP codes.** Permanence comes from the event name instead and travels in
  `DeliveryEvent.permanent`, so the suppression rules act on the provider's own
  verdict rather than on a number nobody sent.

Brevo also publishes **no webhook signature scheme** — the options it documents
are an IP allowlist, credentials in the URL, or a token it hands back. Mint a
secret, pass it to `ensureWebhook`, and compare it on arrival.

### Scaleway Transactional Email

Delivery outcomes are available by polling `GET /emails` — there is no webhook
resource to configure, which is what makes `ScalewayEventSource` usable from a
machine with no public address.

Note that Scaleway's `since` filter applies to a message's **creation** date, not
to its last change. An email sent this morning that bounces this afternoon is
still an email created this morning, so the event source re-reads a lookback
window on purpose rather than polling strictly forward.

### Zoho ZeptoMail

**The API host is the data residency.** `api.zeptomail.eu` is not a mirror of
`api.zeptomail.com`: Zoho stores an account's data in the region it was
registered in, and the regional host *is* that region.

The driver therefore **requires** the host instead of defaulting to one — it
throws on construction if `region` is missing. A silent default would route an EU
account through the US on an omitted field, turning a compliance mistake into
something that looks like a configuration typo. The hosts Zoho publishes are
exported as `ZEPTOMAIL_HOSTS`.

ZeptoMail is also transactional-only by Zoho's own terms: password resets and
notifications, not newsletters.

Domain verification happens in Zoho's console, and the send-mail token is not
authorised for the domain-administration API. `ensureDomain` says so plainly
rather than reporting a verification it cannot perform.

---

## Anything else

If your provider speaks SMTP — and all of them do — `SmtpDriver` already covers
it. You supply the client, because the protocol sits behind the `SmtpTransport`
seam — which keeps the package index loadable in a browser and lets you keep the
SMTP client you have already configured.

What you must supply alongside it is `SmtpRelayAuthentication`: the SPF include
and the DKIM selector, **verbatim from your relay's setup page**. A relay
authenticates the *connection*, not the domain — it has no enrolment step and no
API to ask — so whether your mail actually authenticates is settled in DNS alone.
Declare neither value and the driver demands nothing rather than guessing, and
`isDeliverable()` will refuse to call the domain proven, which is the honest
answer when nothing was ever checked.

See [Adding a provider](custom-providers.md) for the worked example.

## What to look for

Two families of provider both speak SMTP, and the difference matters more than
the price:

- **Transactional relays** are built for application mail. They sign with DKIM on
  *your* domain, report bounces and complaints through an API or webhook, and
  expect machine-generated volume.
- **Mailboxes** — the account a person reads their mail in — are built for human
  correspondence. They tend to cap daily volume, report nothing per message, and
  their terms usually exclude application mail.

Concretely, before committing to one:

- **Can it DKIM-sign as your domain?** Some mailbox providers sign as *their*
  domain, which does not align with yours and leaves DMARC unsatisfied.
- **Will it preserve your `From:` header?** Several mailbox providers silently
  rewrite it to the authenticated account unless the address is a verified alias.
  The sender your users see is then not the one you asked for, and nothing warns
  you.
- **Does it report outcomes?** Without a delivery API or webhook you learn only
  that the relay accepted the message. Asynchronous bounces arrive later as mail
  to the return-path, which this package does not read — so suppressions and
  delivery rates need a `DeliveryEventSource` for that provider.
- **What is the daily cap?** Mailbox providers commonly cap in the hundreds per
  day, which a password-reset flow can exhaust on a bad afternoon.

`ScalewayEventSource` is currently the only `DeliveryEventSource` implementation.
Sending and DNS verification work with any relay today; outcome tracking for a
different provider means implementing that seam against its API.
