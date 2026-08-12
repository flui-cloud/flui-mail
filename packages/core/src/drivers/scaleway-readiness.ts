import { MailReadiness, MailReadinessStep } from '../types';

/**
 * Turning Scaleway's answers into the steps a host can act on.
 *
 * Pure on purpose: the driver does the two requests, this decides what they
 * mean. The interesting logic is entirely in the interpretation — which of
 * these a machine can fix and which needs a person — and that is the part
 * worth testing without a network.
 */

const CONSOLE_IAM = 'https://console.scaleway.com/iam/policies';
const CONSOLE_TEM = 'https://console.scaleway.com/transactional-email/domains';
const PROVIDER = 'scaleway-tem';

/** `GET /domains/{id}/verification`, as far as we read it. */
export interface ScalewayVerification {
  spf_record?: { status?: string };
  dkim_record?: { status?: string };
  dmarc_record?: { status?: string };
  mx_record?: { status?: string };
  autoconfig_state?: {
    enabled?: boolean;
    autoconfigurable?: boolean;
    /** `unknown_reason` | `permission_denied` | `domain_not_found` */
    reason?: string;
  };
}

export interface ScalewayReadinessInput {
  /** The HTTP status of a plain `GET /domains`. The cheapest proof the key works. */
  listStatus: number;
  /** Which project the call was scoped to — most of "no domains" is the wrong one. */
  projectId?: string;
  domain?: string;
  /** `Domain.status` when the domain is already registered. */
  domainStatus?: string;
  verification?: ScalewayVerification;
}

export function scalewayReadiness(input: ScalewayReadinessInput): MailReadiness {
  const steps: MailReadinessStep[] = [credentialStep(input)];

  // Everything below is a question the provider could not be asked, so it is
  // left off rather than guessed at: a step reported `automatable` on the
  // strength of a 403 would send a host to do work that will fail too.
  if (steps[0]?.status === 'satisfied' && input.domain) {
    steps.push(domainStep(input));
    if (input.domainStatus) steps.push(dnsStep(input), verdictStep(input));
  }

  return {
    provider: PROVIDER,
    ready: steps.every((s) => s.status === 'satisfied'),
    steps,
  };
}

/**
 * A 403 here is the whole answer to "does this key cover Transactional Email?".
 *
 * Scaleway keys are account-wide but gated by an IAM policy, so a key that
 * creates servers may still be refused by TEM — and the refusal looks exactly
 * like a wrong key unless it is named.
 */
function credentialStep(input: ScalewayReadinessInput): MailReadinessStep {
  if (input.listStatus === 401) {
    return {
      id: 'credential',
      status: 'manual',
      reason: 'invalid_credential',
      action: 'Scaleway rejected the key itself. Reconnect the provider.',
      consoleUrl: CONSOLE_IAM,
    };
  }
  if (input.listStatus === 403) {
    return {
      id: 'credential',
      status: 'manual',
      reason: 'permission_denied',
      action:
        "The key works but its IAM policy does not cover Transactional Email. Add the " +
        'TransactionalEmail permission set to the policy, scoped to the project holding the domain.',
      consoleUrl: CONSOLE_IAM,
    };
  }
  if (input.listStatus >= 400) {
    return { id: 'credential', status: 'pending', reason: `http_${input.listStatus}` };
  }
  return { id: 'credential', status: 'satisfied' };
}

/** Registering a domain is a plain POST, so its absence is work, not a blocker. */
function domainStep(input: ScalewayReadinessInput): MailReadinessStep {
  if (input.domainStatus) return { id: 'domain', status: 'satisfied' };
  return {
    id: 'domain',
    status: 'automatable',
    reason: input.projectId ? 'not_registered' : 'not_registered_no_project_scope',
  };
}

/**
 * Who publishes SPF/DKIM/DMARC.
 *
 * Scaleway will do it itself when the zone is one of its own and the key may
 * write to it — and it says so, in `autoconfig_state`, including *why* not.
 * `permission_denied` here is a different permission from the one above: this
 * is the DNS zone, not the mail service, and telling them apart is the
 * difference between one console visit and two.
 */
function dnsStep(input: ScalewayReadinessInput): MailReadinessStep {
  const auto = input.verification?.autoconfig_state;
  if (allRecordsValid(input.verification)) return { id: 'dns', status: 'satisfied' };

  if (auto?.enabled && auto?.autoconfigurable) {
    return { id: 'dns', status: 'pending', reason: 'autoconfiguring' };
  }
  if (auto?.reason === 'permission_denied') {
    return {
      id: 'dns',
      status: 'manual',
      reason: 'permission_denied',
      action:
        'Scaleway cannot write the records itself: the key may not manage this DNS zone. ' +
        'Either grant DomainsDNSFullAccess on the zone, or publish the records elsewhere — ' +
        'Flui can write them when it holds the zone.',
      consoleUrl: CONSOLE_TEM,
    };
  }
  if (auto?.reason === 'domain_not_found') {
    return {
      id: 'dns',
      status: 'automatable',
      reason: 'zone_elsewhere',
    };
  }
  return { id: 'dns', status: 'automatable', reason: 'records_outstanding' };
}

/**
 * The provider's verdict, which is its own to give.
 *
 * `checked` is Scaleway's word for "authenticated, will send". Anything short
 * of it is `pending` rather than a failure while the check is still running —
 * calling a domain broken thirty seconds into DNS propagation teaches people
 * to ignore the status.
 */
function verdictStep(input: ScalewayReadinessInput): MailReadinessStep {
  if (input.domainStatus === 'checked') return { id: 'verification', status: 'satisfied' };
  if (input.domainStatus === 'revoked' || input.domainStatus === 'locked') {
    return {
      id: 'verification',
      status: 'manual',
      reason: input.domainStatus,
      action: `Scaleway reports this domain as ${input.domainStatus}. It cannot send until that is lifted.`,
      consoleUrl: CONSOLE_TEM,
    };
  }
  return { id: 'verification', status: 'pending', reason: input.domainStatus ?? 'unknown' };
}

/**
 * MX is excluded deliberately: it governs *receiving*, and this never receives.
 * Requiring it would hold a send-only domain at "not ready" forever.
 */
function allRecordsValid(v: ScalewayVerification | undefined): boolean {
  if (!v) return false;
  const required = [v.spf_record?.status, v.dkim_record?.status];
  return required.length > 0 && required.every((s) => s === 'valid');
}
