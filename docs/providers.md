# Choosing a provider

Nothing in `@flui-cloud/mail` decides which providers are allowed to exist. Two
API drivers ship in the box, a generic SMTP relay covers everyone else, and
`MailProviderId` is an open union so a driver written outside this package names
itself.

This page is about picking one. It is not a compatibility list: no provider is
endorsed here, and none is required.

---

## What ships in the box

Two API drivers, chosen because they fit a self-hosted budget — both charge by
volume with no monthly fee, so a month where you send nothing costs nothing.

| driver | provider | data residency |
| --- | --- | --- |
| `ScalewayTemDriver` | Scaleway Transactional Email | `fr-par` by default, set via `region` |
| `ZeptoMailDriver` | Zoho ZeptoMail | the API host **is** the region — see below |

Free allowances and per-message prices change, so they are deliberately not
reproduced here. Read them from the provider's own pricing page.

Neither driver is privileged. Swapping one for the other, or for the SMTP relay,
is a constructor argument rather than a migration.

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
seam and that is what keeps the package at zero dependencies.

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
