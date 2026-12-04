import type { LegalHoldScopeDto } from '@bolar/contracts';
import { errors } from '@bolar/shared';
import { prisma } from '../../shared/db.js';

export interface HoldCheck { held: boolean; holdIds: string[] }

type ScopeKey = keyof LegalHoldScopeDto;
const SCOPE_KEY_FOR_TYPE: Record<string, ScopeKey> = {
  property: 'propertyIds',
  lease: 'leaseIds',
  case: 'caseIds',
  user: 'userIds',
  document: 'documentIds',
  tenant_profile: 'tenantProfileIds',
};

/**
 * Resolve the chain of (type, id) pairs a resource inherits holds from (Day 49 "prevent deletion for held records").
 * - document / media -> its owner (lease | property | case | tenant_profile) and that owner's parents
 * - lease -> its property and the tenant profiles party to it (and their users), so a hold placed on a tenant or on
 *   their portal user also covers the lease file (review pass 2, B-7)
 * - tenant_profile -> its leases and its linked user; user -> its tenant profiles (and through them their leases)
 * - case -> its lease, property and tenant profile
 * - notification / other -> themselves only
 * A tenant profile reached *through a lease* only expands to its user, never back into its other leases, so a hold on
 * one co-tenant does not spread to unrelated leases of the other parties.
 */
export async function resolveHoldTargets(tenantOrgId: string, resourceType: string, resourceId: string): Promise<{ type: string; id: string }[]> {
  const targets: { type: string; id: string }[] = [{ type: resourceType, id: resourceId }];
  const seen = new Set([`${resourceType}:${resourceId}`]);
  const push = async (type: string, id: string | null | undefined, via?: string) => {
    if (!id || seen.has(`${type}:${id}`)) return;
    seen.add(`${type}:${id}`);
    targets.push({ type, id });
    await expand(type, id, via);
  };
  const expandProfile = async (id: string, via?: string) => {
    const profile = await prisma.tenantProfile.findFirst({ where: { id, tenantOrgId }, select: { userId: true } });
    await push('user', profile?.userId, 'tenant_profile');
    if (via === 'lease') return;
    const parties = await prisma.leaseParty.findMany({ where: { tenantOrgId, tenantProfileId: id }, select: { leaseId: true }, take: 200 });
    for (const p of parties) await push('lease', p.leaseId, 'tenant_profile');
  };
  const expand = async (type: string, id: string, via?: string) => {
    if (type === 'document') {
      const doc = await prisma.document.findFirst({ where: { id, tenantOrgId }, select: { ownerType: true, ownerId: true } });
      if (doc && SCOPE_KEY_FOR_TYPE[doc.ownerType]) await push(doc.ownerType, doc.ownerId, 'document');
    } else if (type === 'media') {
      const m = await prisma.mediaAsset.findFirst({ where: { id, tenantOrgId }, select: { ownerType: true, ownerId: true } });
      if (m && SCOPE_KEY_FOR_TYPE[m.ownerType]) await push(m.ownerType, m.ownerId, 'media');
    } else if (type === 'lease') {
      const lease = await prisma.lease.findFirst({ where: { id, tenantOrgId }, select: { propertyId: true } });
      if (lease) await push('property', lease.propertyId, 'lease');
      // Parties are evidence of the lease (downward), but a lease reached upward from one party's profile must not
      // spread that party's hold to the co-tenants' own records.
      if (via !== 'tenant_profile') {
        const parties = await prisma.leaseParty.findMany({ where: { tenantOrgId, leaseId: id }, select: { tenantProfileId: true }, take: 50 });
        for (const p of parties) await push('tenant_profile', p.tenantProfileId, 'lease');
      }
    } else if (type === 'case') {
      const c = await prisma.case.findFirst({ where: { id, tenantOrgId }, select: { leaseId: true, propertyId: true, tenantProfileId: true } });
      if (c) {
        await push('lease', c.leaseId, 'case');
        await push('property', c.propertyId, 'case');
        await push('tenant_profile', c.tenantProfileId, 'case');
      }
    } else if (type === 'tenant_profile') {
      await expandProfile(id, via);
    } else if (type === 'user') {
      // A portal login inherits the holds of the tenant profiles it is linked to (and, through them, their leases).
      const profiles = await prisma.tenantProfile.findMany({ where: { tenantOrgId, userId: id }, select: { id: true }, take: 50 });
      for (const p of profiles) await push('tenant_profile', p.id, 'user');
    }
  };
  await expand(resourceType, resourceId);
  return targets;
}

/** Largest number of active holds one check evaluates; beyond it the check fails closed rather than skipping holds (B-24). */
export const HOLD_SCAN_CAP = 5000;

/**
 * Is the resource (or any parent it belongs to) covered by an active legal hold?
 * Exported for the document/retention/privacy modules; also served as GET /legal-holds/check.
 */
export async function isHeld(tenantOrgId: string, resourceType: string, resourceId: string): Promise<HoldCheck> {
  const holds = await prisma.legalHold.findMany({ where: { tenantOrgId, status: 'active' }, select: { id: true, scopeJson: true }, take: HOLD_SCAN_CAP });
  if (holds.length === 0) return { held: false, holdIds: [] };
  if (holds.length >= HOLD_SCAN_CAP) throw errors.conflict(`More than ${HOLD_SCAN_CAP} active legal holds; hold evaluation refused (fail closed) until holds are consolidated`);
  const targets = await resolveHoldTargets(tenantOrgId, resourceType, resourceId);
  const holdIds = holds
    .filter((h) => {
      const scope = (h.scopeJson ?? {}) as Partial<Record<ScopeKey, string[]>>;
      return targets.some((t) => {
        const key = SCOPE_KEY_FOR_TYPE[t.type];
        return !!key && (scope[key] ?? []).includes(t.id);
      });
    })
    .map((h) => h.id);
  return { held: holdIds.length > 0, holdIds };
}

/** Convenience for callers that only need a boolean. */
export async function assertNotHeld(tenantOrgId: string, resourceType: string, resourceId: string): Promise<void> {
  const { held } = await isHeld(tenantOrgId, resourceType, resourceId);
  if (held) throw errors.legalHold();
}

/** Flag Document.legalHold for documents directly or indirectly covered so list views can show the badge without a join. */
export async function syncDocumentHoldFlags(tenantOrgId: string, scope: LegalHoldScopeDto, value: boolean): Promise<number> {
  const ownerOr: { ownerType: string; ownerId: { in: string[] } }[] = [];
  if (scope.leaseIds?.length) ownerOr.push({ ownerType: 'lease', ownerId: { in: scope.leaseIds } });
  if (scope.propertyIds?.length) ownerOr.push({ ownerType: 'property', ownerId: { in: scope.propertyIds } });
  if (scope.caseIds?.length) ownerOr.push({ ownerType: 'case', ownerId: { in: scope.caseIds } });
  if (scope.tenantProfileIds?.length) ownerOr.push({ ownerType: 'tenant_profile', ownerId: { in: scope.tenantProfileIds } });
  const where = { tenantOrgId, OR: [...(scope.documentIds?.length ? [{ id: { in: scope.documentIds } }] : []), ...ownerOr] };
  if (where.OR.length === 0) return 0;
  if (!value) {
    // Only clear the flag for documents no longer covered by another active hold.
    const docs = await prisma.document.findMany({ where, select: { id: true } });
    let cleared = 0;
    for (const d of docs) {
      const { held } = await isHeld(tenantOrgId, 'document', d.id);
      if (!held) { await prisma.document.update({ where: { id: d.id }, data: { legalHold: false } }); cleared++; }
    }
    return cleared;
  }
  const r = await prisma.document.updateMany({ where, data: { legalHold: true } });
  return r.count;
}
