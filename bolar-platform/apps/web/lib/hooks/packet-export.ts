'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api-client';
import { usePagedList } from './iam';

export interface ExportManifestDto {
  generatedAt: string; tenantOrgId: string; exportJobId: string; kind: string; source: { type: string; id: string };
  filters: Record<string, unknown>; redaction: { fields?: string[]; note?: string | null }; reviewer: { requestedBy: string; approvedBy: string | null };
  files: { documentId: string; versionId: string | null; title: string; category: string; classification: string; fileName: string | null; sha256: string | null; storageKey: string | null }[];
  auditEvents: { id: string; action: string; resourceType: string; resourceId: string | null; createdAt: string }[];
  subjects: Record<string, unknown>[]; counts: Record<string, number>;
}
export interface ExportJobDto {
  id: string; kind: string; sourceType: string; sourceId: string; status: 'requested' | 'approved' | 'running' | 'complete' | 'failed' | 'denied';
  filtersJson: Record<string, unknown>; redactionJson: { fields?: string[]; note?: string }; manifestJson: ExportManifestDto | null; manifestSha256: string | null; storageKey: string | null;
  requestedBy: string; approvedBy: string | null; completedAt: string | null; error: string | null; createdAt: string; updatedAt: string;
  download?: { url: string; expiresAt: string } | null;
}

export const useExports = (params: { status?: string; kind?: string; sourceType?: string; sourceId?: string } = {}, enabled = true) => usePagedList<ExportJobDto>(['exports'], '/exports', params, enabled);
export const useExport = (id: string | undefined) => useQuery({ queryKey: ['exports', id], queryFn: () => api<ExportJobDto>(`/exports/${encodeURIComponent(id!)}`), enabled: Boolean(id) });

export function useRequestExport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { kind: string; sourceType: string; sourceId: string; filters?: Record<string, unknown>; redaction?: { fields: string[]; note?: string } }) => api<ExportJobDto>('/exports', { method: 'POST', body: input }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['exports'] }),
  });
}
export function useExportDecision() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, decision, note }: { id: string; decision: 'approve' | 'deny'; note: string }) => api<ExportJobDto>(`/exports/${encodeURIComponent(id)}/${decision}`, { method: 'POST', body: { note } }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['exports'] }); void qc.invalidateQueries({ queryKey: ['agency-requests'] }); },
  });
}

export interface AuditManifestDto { count: number; sha256: string; rows: unknown[]; generatedAt: string }
const auditManifestPath = (resourceType: string, resourceId: string) => `/audit/export?${new URLSearchParams({ resourceType, resourceId })}`;
export const useAuditManifest = (resourceType: string | undefined, resourceId: string | undefined, enabled = false) =>
  useQuery({ queryKey: ['audit-manifest', resourceType, resourceId], queryFn: () => api<AuditManifestDto>(auditManifestPath(resourceType!, resourceId!)), enabled: enabled && Boolean(resourceType && resourceId) });

/**
 * The audit export route is bearer-only (`auth: 'mfa'`), so a plain link can never authenticate. Fetch it through the API
 * client (token + act-as header) and hand the JSON to the browser as a download.
 */
export function useDownloadAuditManifest() {
  return useMutation({
    mutationFn: async ({ resourceType, resourceId }: { resourceType: string; resourceId: string }) => {
      const manifest = await api<AuditManifestDto>(auditManifestPath(resourceType, resourceId));
      saveJson(`audit-manifest-${resourceType}-${resourceId}.json`, manifest);
      return manifest;
    },
  });
}

export function saveJson(fileName: string, value: unknown) {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = fileName; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
