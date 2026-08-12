import { scalewayReadiness } from './scaleway-readiness';

const OK = { listStatus: 200, projectId: 'proj', domain: 'example.com' };
const step = (r: ReturnType<typeof scalewayReadiness>, id: string) =>
  r.steps.find((s) => s.id === id);

describe('reading Scaleway back', () => {
  it('names a missing TEM permission instead of leaving it as a 403', () => {
    // The whole point: a key that builds servers can still be refused by
    // Transactional Email, and the refusal is indistinguishable from a bad key
    // unless something says so.
    const r = scalewayReadiness({ listStatus: 403 });
    expect(r.ready).toBe(false);
    expect(step(r, 'credential')).toMatchObject({
      status: 'manual',
      reason: 'permission_denied',
    });
    expect(step(r, 'credential')?.action).toMatch(/TransactionalEmail permission set/);
  });

  it('tells an unusable key apart from an unauthorised one', () => {
    expect(step(scalewayReadiness({ listStatus: 401 }), 'credential')?.reason).toBe(
      'invalid_credential',
    );
  });

  it('asks nothing further once the credential is refused', () => {
    // A step reported `automatable` on the strength of a 403 sends the host off
    // to do work that will fail the same way.
    expect(scalewayReadiness({ listStatus: 403, domain: 'example.com' }).steps).toHaveLength(1);
  });

  it('treats an unregistered domain as work, not as a blocker', () => {
    const r = scalewayReadiness(OK);
    expect(step(r, 'domain')).toMatchObject({ status: 'automatable', reason: 'not_registered' });
    expect(r.ready).toBe(false);
  });

  it('is ready only when SPF and DKIM are valid and Scaleway says checked', () => {
    const r = scalewayReadiness({
      ...OK,
      domainStatus: 'checked',
      verification: { spf_record: { status: 'valid' }, dkim_record: { status: 'valid' } },
    });
    expect(r.ready).toBe(true);
    expect(r.steps.map((s) => s.status)).toEqual(['satisfied', 'satisfied', 'satisfied', 'satisfied']);
  });

  it('does not hold a send-only domain back over MX', () => {
    // MX governs receiving. Requiring it would leave a perfectly good sending
    // domain at "not ready" for good.
    const r = scalewayReadiness({
      ...OK,
      domainStatus: 'checked',
      verification: {
        spf_record: { status: 'valid' },
        dkim_record: { status: 'valid' },
        mx_record: { status: 'not_found' },
      },
    });
    expect(r.ready).toBe(true);
  });

  it('calls an autoconfiguring domain pending, not broken', () => {
    const r = scalewayReadiness({
      ...OK,
      domainStatus: 'autoconfiguring',
      verification: {
        spf_record: { status: 'not_found' },
        autoconfig_state: { enabled: true, autoconfigurable: true },
      },
    });
    expect(step(r, 'dns')).toMatchObject({ status: 'pending', reason: 'autoconfiguring' });
    expect(step(r, 'verification')).toMatchObject({ status: 'pending' });
    expect(r.ready).toBe(false);
  });

  it('separates the DNS permission from the mail permission', () => {
    // Two different grants, two different console visits. Collapsing them sends
    // someone to fix the wrong one.
    const r = scalewayReadiness({
      ...OK,
      domainStatus: 'pending',
      verification: {
        spf_record: { status: 'not_found' },
        autoconfig_state: { enabled: true, autoconfigurable: false, reason: 'permission_denied' },
      },
    });
    expect(step(r, 'credential')?.status).toBe('satisfied');
    expect(step(r, 'dns')).toMatchObject({ status: 'manual', reason: 'permission_denied' });
    expect(step(r, 'dns')?.action).toMatch(/DNS zone/);
  });

  it('treats a zone Scaleway does not hold as ours to publish', () => {
    const r = scalewayReadiness({
      ...OK,
      domainStatus: 'pending',
      verification: {
        autoconfig_state: { enabled: false, autoconfigurable: false, reason: 'domain_not_found' },
      },
    });
    expect(step(r, 'dns')).toMatchObject({ status: 'automatable', reason: 'zone_elsewhere' });
  });

  it('surfaces a revoked domain as something only a person can lift', () => {
    const r = scalewayReadiness({
      ...OK,
      domainStatus: 'revoked',
      verification: { spf_record: { status: 'valid' }, dkim_record: { status: 'valid' } },
    });
    expect(step(r, 'verification')).toMatchObject({ status: 'manual', reason: 'revoked' });
  });
});
