'use client';
import { safeHttpLink } from '@/lib/url';

/**
 * Link to a rule's legal source. Only http(s) URLs become an href (the contract enforces the same rule, but evidence copies
 * and older rows are not re-validated); anything else renders as inert text. The hostname is shown so a reviewer sees where
 * the link goes before clicking.
 */
export function SourceLink({ url, label = 'source', className = 'text-cobalt-600 underline', showHost = true }: { url: string | null | undefined; label?: string; className?: string; showHost?: boolean }) {
  const link = safeHttpLink(url);
  if (!link) return url ? <span className="text-muted" title="Only http(s) sources are linked">{label} (unlinked)</span> : null;
  return (
    <a className={className} href={link.href} target="_blank" rel="noopener noreferrer">
      {label}{showHost && <span className="text-muted"> ({link.host})</span>}
    </a>
  );
}
