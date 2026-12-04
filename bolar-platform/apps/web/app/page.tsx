'use client';
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { Button } from '@/components/ui';
import { ErrorState, Skeleton } from '@/components/ui/state-view';

export default function Home() {
  const { status, me, error, refetch, logout } = useAuth();
  const router = useRouter();
  useEffect(() => {
    // A session that still owes its MFA code goes back to the step-up, never into a portal.
    if (status === 'anonymous' || status === 'mfa_required') router.replace('/login');
    if (status === 'authenticated' && me) router.replace(me.portals[0] ?? '/login');
  }, [status, me, router]);
  if (status === 'error') {
    return (
      <div className="mx-auto max-w-lg p-8">
        <ErrorState error={error} onRetry={() => void refetch()} />
        <Button variant="secondary" className="mt-4" onClick={() => void logout().then(() => router.replace('/login'))}>Sign out</Button>
      </div>
    );
  }
  return <div className="p-8"><Skeleton kind="detail" /></div>;
}
