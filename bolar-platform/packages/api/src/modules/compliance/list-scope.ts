import { errors, ROLE_PERMISSIONS, type Permission, type Relation, type RequestContext } from '@bolar/shared';
import { prisma } from '../../shared/db.js';
import { audit } from '../../shared/audit.js';

/**
 * List-query scoping for governance modules (review pass 2, B-15). `requireAccess` applies scoped roles to single
 * resources; list routes need the same narrowing up front, otherwise a property-scoped manager or a case-scoped lawyer
 * sees the whole org's queue. Two shapes:
 *  - `propertyListScope` turns the actor's roles (property/subaccount scope) and relationship edges into the property
 *    ids a list may show; an org/platform-scoped role granting the permission sees everything.
 *  - `requireOrgWideList` denies (403 + audit) lists of records that have no property dimension (privacy requests,
 *    legal holds, the compliance queue) to actors without an org/platform-scoped role for the permission.
 */
export type ListScope = { all: true } | { all: false; propertyIds: string[] };

function grants(role: string, permission: Permission): boolean {
  return ((ROLE_PERMISSIONS as Record<string, readonly string[]>)[role] ?? []).includes(permission);
}

/** Does an org- or platform-scoped role grant the permission (so the actor may list org-wide)? */
export function hasOrgWideRole(ctx: RequestContext, permission: Permission): boolean {
  return ctx.roles.some((r) => (r.scopeType === 'org' || r.scopeType === 'platform') && grants(r.role, permission));
}

export async function propertyListScope(ctx: RequestContext, permission: Permission, relations: Relation[] = []): Promise<ListScope> {
  if (!ctx.actor || !ctx.tenantOrgId) return { all: false, propertyIds: [] };
  if (hasOrgWideRole(ctx, permission)) return { all: true };
  const tenantOrgId = ctx.tenantOrgId;
  const granting = ctx.roles.filter((r) => grants(r.role, permission));
  const ids = new Set(granting.filter((r) => r.scopeType === 'property' && r.scopeId).map((r) => r.scopeId!));
  const subaccountIds = granting.filter((r) => r.scopeType === 'subaccount' && r.scopeId).map((r) => r.scopeId!);
  if (subaccountIds.length) {
    const props = await prisma.property.findMany({ where: { tenantOrgId, subaccountId: { in: subaccountIds } }, select: { id: true }, take: 1000 });
    for (const p of props) ids.add(p.id);
  }
  if (relations.length && ctx.permissions.has(permission)) {
    const now = new Date();
    const edges = await prisma.relationshipEdge.findMany({
      where: { tenantOrgId, subjectType: 'user', subjectId: ctx.actor.userId, objectType: 'property', relation: { in: relations }, AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ endsAt: null }, { endsAt: { gt: now } }] }] },
      select: { objectId: true }, take: 1000,
    });
    for (const e of edges) ids.add(e.objectId);
  }
  return { all: false, propertyIds: [...ids] };
}

/** Prisma fragment for a model with a direct `propertyId` column. */
export function propertyIdWhere(scope: ListScope): { propertyId?: { in: string[] } } {
  return scope.all ? {} : { propertyId: { in: scope.propertyIds } };
}

/** Deny an org-wide list to actors whose roles are all narrower than the org (audited 403). */
export async function requireOrgWideList(ctx: RequestContext, permission: Permission, resourceType: string): Promise<void> {
  if (!ctx.actor) throw errors.unauthenticated();
  if (hasOrgWideRole(ctx, permission)) return;
  await audit(ctx, { action: 'access.denied', resourceType, resourceId: null, outcome: 'deny', metadata: { permission, reason: 'org-wide list requires an org-scoped role' } });
  throw errors.forbidden();
}
