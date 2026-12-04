import { z } from 'zod';
import { decodeCursor, errors } from '@bolar/shared';

/**
 * Validated keyset cursors (review pass 2, finding A-19). `decodeCursor` returns whatever JSON the client sent, so a
 * cursor like `e30` (`{}`) used to reach Prisma as `cursor: { id: undefined }` and surface as a 500. Every list route
 * parses its cursor through one of these schemas and answers 400 `validation` on a mismatch instead.
 *
 * Lives in the property module only because `shared/` is owned by another stream; it is module-agnostic.
 */
const idPart = z.string().min(1).max(64);
const isoPart = z.string().min(1).refine((v) => !Number.isNaN(new Date(v).getTime()), 'Invalid date');

export const idCursor = z.object({ id: idPart });
export const createdAtIdCursor = z.object({ createdAt: isoPart, id: idPart });
export const changedAtIdCursor = z.object({ changedAt: isoPart, id: idPart });
export const unitNumberIdCursor = z.object({ unitNumber: z.string().min(1).max(64), id: idPart });

export function parseCursor<T extends z.ZodTypeAny>(raw: string | undefined, schema: T): z.infer<T> | null {
  if (!raw) return null;
  const decoded = decodeCursor<Record<string, string | number>>(raw);
  const r = decoded && typeof decoded === 'object' && !Array.isArray(decoded) ? schema.safeParse(decoded) : null;
  if (!r || !r.success) throw errors.validation([{ path: 'query.cursor', message: 'Malformed cursor' }]);
  return r.data;
}

/** Prisma `cursor`/`skip` fragment for lists ordered by id. */
export function idCursorArgs(raw: string | undefined): { cursor: { id: string }; skip: 1 } | Record<string, never> {
  const c = parseCursor(raw, idCursor);
  return c ? { cursor: { id: c.id }, skip: 1 } : {};
}
