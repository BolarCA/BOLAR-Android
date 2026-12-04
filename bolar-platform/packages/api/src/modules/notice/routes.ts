import { Router } from 'express';
import { idParams, notice, noticeWithGuard, noticePage, noticeQuery, createNotice, rejectNotice } from '@bolar/contracts';
import { errors, toPage, type Permission, type RequestContext } from '@bolar/shared';
import { defineRoute, mount, toDto } from '../../shared/route.js';
import { prisma, tenantDb } from '../../shared/db.js';
import { audit } from '../../shared/audit.js';
import { publish } from '../../shared/events.js';
import { unresolvedBlocks } from '../compliance/service.js';
import { notify, resolveAddress } from '../notification/service.js';
import { idCursorArgs } from '../property/cursor.js';
import { createNoticeDraft, loadVisibleNotice, noticeMachine, noticeSubject, visibleNoticeWhere, NOTICE_READ_PERMISSIONS, type NoticeStatus } from './service.js';

/**
 * Notice module (Days 43-45). Drafting needs notice:draft; approval needs notice:approve and a different human than the
 * author; sending is allowed only from approved. Guard hits are attached to the notice and shown to the approver.
 * Reads and transitions are scoped to the notices the actor may see (service.ts `visibleNoticeWhere`, A-6).
 */
async function requireNoticeReader(ctx: RequestContext): Promise<void> {
  if (!NOTICE_READ_PERMISSIONS.some((p) => ctx.permissions.has(p))) {
    await audit(ctx, { action: 'access.denied', resourceType: 'notice', resourceId: null, outcome: 'deny', metadata: { permission: 'notice:draft|notice:approve', reason: 'no notice permission' } });
    throw errors.forbidden();
  }
}

async function withRecipient<T extends { recipientId: string }>(ctx: RequestContext, rows: T[]) {
  const ids = [...new Set(rows.map((r) => r.recipientId))];
  const profiles = ids.length ? await tenantDb(ctx).tenantProfile.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true } }) : [];
  const names = new Map(profiles.map((p) => [p.id, p.displayName]));
  return rows.map((r) => ({ ...toDto(r), recipientName: names.get(r.recipientId) }));
}

/**
 * Status transitions are conditional updates (review pass 2, finding A-12): the row must still be in the status the
 * guard was evaluated against, so two concurrent sends (or an approve racing a cancel) cannot both succeed; the loser
 * sees a 409 invalid_transition from the state that actually won.
 */
async function transition(ctx: RequestContext, id: string, to: NoticeStatus, extra: Record<string, unknown> = {}) {
  const db = tenantDb(ctx);
  const row = await loadVisibleNotice(ctx, id);
  const from = row.status as NoticeStatus;
  noticeMachine.assertTransition(from, to, [...ctx.permissions] as Permission[]);
  const result = await db.notice.updateMany({ where: { id: row.id, status: from }, data: { status: to, ...extra } });
  if (result.count === 0) {
    const current = await db.notice.findFirst({ where: { id: row.id }, select: { status: true } });
    throw errors.invalidTransition(current?.status ?? from, to);
  }
  const updated = await db.notice.findFirstOrThrow({ where: { id: row.id } });
  await audit(ctx, { action: `notice.${to}`, resourceType: 'notice', resourceId: row.id, before: { status: from }, after: { status: to } });
  return { row, updated };
}

export const noticeRoutes = [
  defineRoute({ method: 'get', path: '/notices', operationId: 'listNotices', summary: 'List notices (drafters, approvers and compliance readers)', tags: ['notice'], auth: 'session',
    request: { query: noticeQuery }, responses: { 200: noticePage },
    handler: async ({ query, ctx }) => {
      await requireNoticeReader(ctx);
      const { cursor, limit, ...filters } = query;
      const rows = await tenantDb(ctx).notice.findMany({ where: { AND: [await visibleNoticeWhere(ctx), filters] }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1, ...idCursorArgs(cursor) });
      const page = toPage(rows, limit);
      return { body: { ...page, items: await withRecipient(ctx, page.items) } };
    } }),
  defineRoute({ method: 'post', path: '/notices', operationId: 'createNotice', summary: 'Draft a notice from a template; guard and notice rules run before it can be submitted', tags: ['notice'], auth: 'mfa', permission: 'notice:draft',
    request: { body: createNotice }, responses: { 201: noticeWithGuard },
    handler: async ({ body, ctx }) => ({ status: 201, body: await createNoticeDraft(ctx, body) }) }),
  defineRoute({ method: 'get', path: '/notices/:id', operationId: 'getNotice', summary: 'Get a notice', tags: ['notice'], auth: 'session',
    request: { params: idParams }, responses: { 200: notice },
    handler: async ({ params, ctx }) => {
      await requireNoticeReader(ctx);
      const row = await loadVisibleNotice(ctx, params.id);
      return { body: (await withRecipient(ctx, [row]))[0] };
    } }),
  defineRoute({ method: 'post', path: '/notices/:id/submit', operationId: 'submitNotice', summary: 'Submit a draft for approval (blocked while a block-level rule hit is unresolved)', tags: ['notice'], auth: 'mfa', permission: 'notice:draft',
    request: { params: idParams }, responses: { 200: notice },
    handler: async ({ params, ctx }) => {
      const blocks = await unresolvedBlocks(ctx, 'notice', params.id);
      if (blocks.length) throw errors.conflict(`Blocked by rule ${blocks.join(', ')}: resolve the compliance queue item before submitting`);
      const { updated } = await transition(ctx, params.id, 'pending_approval');
      return { status: 200, body: toDto(updated) };
    } }),
  defineRoute({ method: 'post', path: '/notices/:id/approve', operationId: 'approveNotice', summary: 'Approve a notice (approver cannot be the author)', tags: ['notice'], auth: 'mfa', permission: 'notice:approve',
    request: { params: idParams }, responses: { 200: notice },
    handler: async ({ params, ctx }) => {
      const existing = await loadVisibleNotice(ctx, params.id);
      if (existing.createdBy === ctx.actor!.userId) throw errors.forbidden('You cannot approve a notice you drafted');
      const { updated } = await transition(ctx, params.id, 'approved', { approvedBy: ctx.actor!.userId, approvedAt: new Date() });
      await publish(ctx, 'notice.approved', { noticeId: updated.id, recipientId: updated.recipientId, templateKey: updated.templateKey });
      return { status: 200, body: toDto(updated) };
    } }),
  defineRoute({ method: 'post', path: '/notices/:id/reject', operationId: 'rejectNotice', summary: 'Reject a pending notice with a note', tags: ['notice'], auth: 'mfa', permission: 'notice:approve',
    request: { params: idParams, body: rejectNotice }, responses: { 200: notice },
    handler: async ({ params, body, ctx }) => {
      const { updated } = await transition(ctx, params.id, 'rejected');
      await audit(ctx, { action: 'notice.review_note', resourceType: 'notice', resourceId: updated.id, metadata: { note: body.note } });
      return { status: 200, body: toDto(updated) };
    } }),
  defineRoute({ method: 'post', path: '/notices/:id/send', operationId: 'sendNotice', summary: 'Mark an approved notice as sent and deliver the approved body by email (409 when the recipient cannot be reached)', tags: ['notice'], auth: 'mfa', permission: 'notice:draft',
    request: { params: idParams }, responses: { 200: notice },
    handler: async ({ params, ctx }) => {
      // What is delivered is exactly what was approved (review pass 2, finding A-4): the approved `bodyDraft` goes to the
      // notification service as pre-rendered content instead of re-rendering the template key (which drifts when an org
      // template is approved in between, and never resolves for ad-hoc notices). Delivery is resolved *before* the
      // status flips so a notice is never marked sent while the tenant receives nothing.
      const row = await loadVisibleNotice(ctx, params.id);
      noticeMachine.assertTransition(row.status as NoticeStatus, 'sent', [...ctx.permissions] as Permission[]);
      // Delivery target: the recipient's portal login when it has a usable email, otherwise the email on the tenant
      // profile (applicants in the FCRA flow rarely hold a login yet). Neither -> 409, nothing is marked sent.
      const recipient = await prisma.tenantProfile.findFirst({ where: { id: row.recipientId, tenantOrgId: ctx.tenantOrgId! }, select: { userId: true, email: true } });
      if (!recipient) throw errors.conflict('The recipient profile no longer exists');
      const viaLogin = recipient.userId ? await resolveAddress(ctx.tenantOrgId!, 'email', recipient.userId) : { address: null, reason: 'no_portal_login' };
      const target = viaLogin.address ? { recipientUserId: recipient.userId! } : recipient.email ? { recipientAddress: recipient.email } : null;
      if (!target) throw errors.conflict(`The recipient cannot be reached by email (${viaLogin.reason ?? 'no_address'})`);
      const { updated } = await transition(ctx, params.id, 'sent', { sentAt: new Date() });
      const n = await notify(ctx, {
        ...target, channel: 'email', templateKey: updated.templateKey,
        variables: { noticeId: updated.id }, content: { subject: noticeSubject(updated.kind), body: updated.bodyDraft },
        idempotencyKey: `notice:${updated.id}:send`,
      });
      await publish(ctx, 'notice.sent', { noticeId: updated.id, recipientId: updated.recipientId, templateKey: updated.templateKey, notificationId: n.id });
      return { status: 200, body: toDto(updated) };
    } }),
  defineRoute({ method: 'post', path: '/notices/:id/cancel', operationId: 'cancelNotice', summary: 'Cancel a notice that has not been sent', tags: ['notice'], auth: 'mfa', permission: 'notice:draft',
    request: { params: idParams }, responses: { 200: notice },
    handler: async ({ params, ctx }) => ({ status: 200, body: toDto((await transition(ctx, params.id, 'canceled')).updated) }) }),
  defineRoute({ method: 'post', path: '/notices/:id/reopen', operationId: 'reopenNotice', summary: 'Return a rejected notice to draft for edits', tags: ['notice'], auth: 'mfa', permission: 'notice:draft',
    request: { params: idParams }, responses: { 200: notice },
    handler: async ({ params, ctx }) => ({ status: 200, body: toDto((await transition(ctx, params.id, 'draft')).updated) }) }),
];

export const noticeRouter: Router = Router();
mount(noticeRouter, noticeRoutes);
