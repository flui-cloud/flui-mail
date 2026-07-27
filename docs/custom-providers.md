# Adding a provider

Two drivers ship in the box — Scaleway Transactional Email and Zoho ZeptoMail —
but neither is privileged. Everything is normalised to `MailDriver`, so anything
else is a file in your own project.

There are two ways in, and the first one usually means writing no driver at all.

---

## 1. A relay that speaks SMTP

Which is all of them. `SmtpDriver` is already the driver; you supply the client.

The protocol sits behind the `SmtpTransport` seam because `@flui-cloud/mail` has
zero dependencies and keeps them — it is consumed by a CLI on someone's laptop, by
a multi-tenant platform, and (for its types) by a browser component, and a socket
library would exclude the third.

```ts
import nodemailer from 'nodemailer';
import { SmtpDriver, type MailAddress } from '@flui-cloud/mail';

const relay = nodemailer.createTransport({
  host: 'smtp.your-provider.net',
  port: 587,
  auth: { user: process.env.SMTP_USERNAME!, pass: process.env.SMTP_PASSWORD! },
});

const addr = (a: MailAddress) => ({ address: a.email, name: a.name });

export const mail = new SmtpDriver(
  {
    async send(message) {
      const info = await relay.sendMail({
        from: addr(message.from),
        to: message.to.map(addr),
        replyTo: message.replyTo && addr(message.replyTo),
        subject: message.subject,
        text: message.text,
        html: message.html,
        headers: message.headers,
      });
      return { messageId: info.messageId ?? null, accepted: info.accepted.length };
    },
  },
  {
    spfInclude: 'spf.your-provider.net',
    dkim: { selector: 'mail2026', value: 'v=DKIM1; k=rsa; p=…' },
  },
);
```

`message.headers` is always an object, so the adapter never has to decide what to
do when it is missing — and it already carries the caller's `reference`, which is
how a correlation id survives into a bounce report.

### The second argument is not optional in spirit

A relay authenticates the *connection*, not the domain: it has no enrolment step,
nothing to wait for and no API to ask, so `ensureDomain` reports `verified: true`
and means only that. Whether the mail **authenticates** is settled in DNS alone.

Those two values are what `verifyPublished` then checks against what the world
actually resolves. Both come from your relay's setup page — verbatim:

- `spfInclude` is the bare hostname, not the whole record. It gets merged *into*
  whatever SPF record your domain already publishes, before the `all` mechanism,
  because a domain may have exactly one and a term written after `all` authorises
  nothing while looking exactly as though it did.
- `dkim.selector` is issued with the key. **Never invent one.** A correct key
  published under a wrong selector never verifies and looks perfectly correct.

Declare neither and the driver demands nothing rather than guessing — and
`isDeliverable()` will then refuse to call the domain proven, which is the honest
answer when nothing was ever checked.

---

## 2. A provider with its own HTTP API

Implement `MailDriver` — three members:

```ts
interface MailDriver {
  readonly id: MailProviderId;
  send(req: SendRequest): Promise<SendResult>;
  ensureDomain(domain: string): Promise<DomainStatus>;
}
```

`MailProviderId` is an open union, so your driver names itself.

The helpers that keep behaviour consistent across drivers are exported:
`assertSendable` rejects an empty message before spending a request on it, and
`raiseHttp` maps a failed response onto the right error class — 401/403 to
`MailAuthError`, other 4xx to `MailRejectedError`, 5xx to `MailError` — keeping
the provider's own text, which for a rejection is usually the only thing that
explains it.

```ts
import {
  assertSendable, raiseHttp,
  type MailDriver, type SendRequest, type DomainStatus,
} from '@flui-cloud/mail';

export class YourProviderDriver implements MailDriver {
  readonly id = 'your-provider';

  constructor(private readonly token: string, private readonly http = fetch) {}

  async send(req: SendRequest) {
    assertSendable(req, this.id);
    const res = await this.http('https://api.your-provider.net/v1/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        /* Their schema, checked against their schema — see the note below. */
      }),
    });
    if (!res.ok) await raiseHttp(res, this.id);

    const { id } = (await res.json()) as { id: string };
    return { provider: this.id, messageId: id, accepted: req.to.length };
  }

  async ensureDomain(domain: string): Promise<DomainStatus> {
    // Idempotent: this is the call a "waiting for verification" loop makes
    // repeatedly. Report what the provider still wants published, using the
    // record names it states — never names you derived.
    return { domain, verified: false, records: [] };
  }
}
```

### Take `fetch` as an argument

Not a formality. It is what lets the whole request and response path be tested
with no network, no mock server and no live account — which matters when the
alternative is discovering a payload bug on a provider that bills per message.
Both built-in drivers are tested exactly this way.

### Verify the payload against a schema, never against prose

Narrative API documentation routinely omits field names, and a field named wrongly
fails in a way that reads like a credentials problem. Scaleway publishes OpenAPI;
reading it is what caught a DKIM selector that was about to be invented here.

---

## Reporting outcomes

A driver sends. Whether the message *arrived* comes back separately, through
`DeliveryEventSource` (poll a provider that cannot reach you) or
`DeliveryEventSink` (receive a webhook). `ScalewayEventSource` is the worked
example of the first.

Two things to carry across when you write one:

- **`code`** — the receiving server's SMTP status code. 5xx is permanent and 4xx
  temporary, and that difference is the whole of whether an address gets
  suppressed. Greylisting is *designed* to look like a failure the first time.
- **`reason`** — the server's own words, verbatim. `550 5.7.1 SPF check failed for
  example.com` is the only text that says *why*, and any paraphrase loses the part
  worth reading.

Polling reports **state, not history**: the same message comes back with a changed
verdict once it turns, so a sink must upsert on `messageId` + `recipient` rather
than append.
