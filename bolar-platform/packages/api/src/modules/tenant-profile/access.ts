import { errors, type Permission, type RequestContext, type Role } from '@bolar/shared';
import type { Prisma } from '@bolar/db';
import { prisma, tenantDb } from '../../shared/db.js';
import { audit } from '../../shared/audit.js';

/**
 * Tenant-profile visibility (review pass 2, finding A-7). `tenant_profile:read/write` is held by org-scoped roles that
 * must not see every individual in the org: a `corp_admin` is bound to its business account and a `landlord` to the
 * properties it owns. Visibility therefore comes from the actor's relationships, not from the permission alone:
 *
 * - org/platform-scoped staff (admins, org-wide managers, compliance, lawyers, support) see every profile;
 * - property/subaccount-scoped staff and landlords (`owner_of` property/portfolio edges) see the parties of leases at
 *   properties in their scope;
 * - corporate admins see profiles of their business account(s): the subaccount(s) their role is scoped to, or
 *   `member_of`/`manages` edges to a business_account;
 * - everyone sees the profile linked to their own login.
 *
 * Denials are audited as `access.denied` and answered 404 so existence is not leaked.
 */
const RESOURCE = 'tenant_profile';
const ORG_WIDE_ROLES: readonly Role[] = ['platform_admin', 'org_admin', 'property_manager', 'compliance_officer', 'lawyer', 'support_agent'];
/** Roles that may change who a profile is linked to, its status/kind or its business account. */
export const STAFF_WRITER_ROLES: readonly Role[] = ['platform_admin', 'org_admin', 'subaccount_admin', 'property_manager'];

const activeEdge = (now: Date) => ({ AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ endsAt: null }, { endsAt: { gt: now } }] }] });

export const isStaffWriter = (ctx: RequestContext): boolean => ctx.roles.some((r) => STAFF_WRITER_ROLES.includes(r.role));

export function hasOrgWideProfileAccess(ctx: RequestContext): boolean {
  return ctx.roles.some((r) => ORG_WIDE_ROLES.includes(r.role) && (r.scopeType === 'org' || r.scopeType === 'platform'));
}

/** Prisma filter restricting a TenantProfile query to what the actor may see for `permission`. */
export async function visibleProfileWhere(ctx: RequestContext, permission: Permission): Promise<Prisma.TenantProfileWhereInput> {
  if (!ctx.actor || !ctx.tenantOrgId || !ctx.permissions.has(permission)) return { id: { in: [] } };
  if (hasOrgWideProfileAccess(ctx)) return {};
  const tenantOrgId = ctx.tenantOrgId;
  const now = new Date();
  const or: Prisma.TenantProfileWhereInput[] = [{ userId: ctx.actor.userId }];

  const propertyIds = new Set(ctx.roles.filter((r) => r.scopeType === 'property' && r.scopeId).map((r) => r.scopeId!));
  const subaccountIds = new Set(ctx.roles.filter((r) => r.scopeType === 'subaccount' && r.scopeId && r.role !== 'corp_admin').map((r) => r.scopeId!));
  const businessAccountIds = new Set<string>();
  const edges = await prisma.relationshipEdge.findMany({
    where: {
      tenantOrgId, subjectType: 'user', subjectId: ctx.actor.userId, ...activeEdge(now),
      OR: [
        { objectType: 'property', relation: { in: ['owner_of', 'manages'] } },
        { objectType: 'portfolio', relation: 'owner_of' },
        { objectType: 'subaccount', relation: { in: ['manages', 'member_of'] } },
        { objectType: 'business_account', relation: { in: ['manages', 'member_of'] } },
      ],
    },
    select: { objectType: true, objectId: true },
  });
  const portfolioIds: string[] = [];
  for (const e of edges) {
    if (e.objectType === 'property') propertyIds.add(e.objectId);
    else if (e.objectType === 'portfolio') portfolioIds.push(e.objectId);
    else if (e.objectType === 'subaccount') subaccountIds.add(e.objectId);
    else businessAccountIds.add(e.objectId);
  }
  if (portfolioIds.length) {
    const props = await prisma.property.findMany({ where: { tenantOrgId, portfolioId: { in: portfolioIds } }, select: { id: true } });
    props.forEach((p) => propertyIds.add(p.id));
  }
  const corpSubaccounts = ctx.roles.filter((r) => r.role === 'corp_admin' && r.scopeType === 'subaccount' && r.scopeId).map((r) => r.scopeId!);
  if (corpSubaccounts.length) {
    const subs = await prisma.subaccount.findMany({ where: { tenantOrgId, id: { in: corpSubaccounts } }, select: { businessAccountId: true } });
    subs.forEach((s) => businessAccountIds.add(s.businessAccountId));
  }

  const leaseOr: Prisma.LeaseWhereInput[] = [];
  if (propertyIds.size) leaseOr.push({ propertyId: { in: [...propertyIds] } });
  if (subaccountIds.size) leaseOr.push({ unit: { property: { subaccountId: { in: [...subaccountIds] } } } });
  if (leaseOr.length) or.push({ parties: { some: { lease: { OR: leaseOr } } } });
  if (businessAccountIds.size) or.push({ businessAccountId: { in: [...businessAccountIds] } });
  return { OR: or };
}

/** Enforce `permission` on one profile: coarse permission, then relationship visibility. Denied -> audited 404. */
export async function requireProfileAccess(ctx: RequestContext, row: { id: string }, permission: Permission): Promise<void> {
  if (!ctx.actor) throw errors.unauthenticated();
  const deny = async (reason: string): Promise<never> => {
    await audit(ctx, { action: 'access.denied', resourceType: RESOURCE, resourceId: row.id, outcome: 'deny', metadata: { permission, reason } });
    throw errors.notFound();
  };
  if (!ctx.permissions.has(permission)) await deny('permission not granted by any role');
  if (hasOrgWideProfileAccess(ctx)) return;
  const visible = await tenantDb(ctx).tenantProfile.findFirst({ where: { id: row.id, ...(await visibleProfileWhere(ctx, permission)) }, select: { id: true } });
  if (!visible) await deny('no covering role or relationship');
}
