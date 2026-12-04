import { describe, it, expect } from 'vitest';
import { MemoryProcessedJobStore, RedisProcessedJobStore, withIdempotency, createProcessedJobStore } from '../idempotency.js';

describe('worker job idempotency wrapper (Days 91-104)', () => {
  it('runs a job once and skips redeliveries with the same jobId per queue', async () => {
    const store = new MemoryProcessedJobStore();
    let runs = 0;
    const run = withIdempotency('domain-events', async () => { runs++; }, { store });
    expect(await run({}, 'job-1')).toBe('processed');
    expect(await run({}, 'job-1')).toBe('skipped_duplicate');
    expect(await run({}, 'job-1')).toBe('skipped_duplicate');
    expect(runs).toBe(1);
    // same id on another queue is a different job
    const other = withIdempotency('notifications', async () => { runs++; }, { store });
    expect(await other({}, 'job-1')).toBe('processed');
    expect(runs).toBe(2);
  });

  it('releases the marker when the handler fails so the retry can run', async () => {
    const store = new MemoryProcessedJobStore();
    let attempts = 0;
    const run = withIdempotency('exports', async () => { attempts++; if (attempts === 1) throw new Error('transient'); }, { store });
    await expect(run({}, 'j')).rejects.toThrow('transient');
    expect(await run({}, 'j')).toBe('processed');
    expect(await run({}, 'j')).toBe('skipped_duplicate');
    expect(attempts).toBe(2);
  });

  it('expires markers after the TTL and always runs jobs without an id', async () => {
    let now = 1_000_000;
    const store = new MemoryProcessedJobStore(() => now);
    let runs = 0;
    const run = withIdempotency('q', async () => { runs++; }, { store, ttlSeconds: 60 });
    await run({}, 'a');
    now += 59_000;
    expect(await run({}, 'a')).toBe('skipped_duplicate');
    now += 2_000;
    expect(await run({}, 'a')).toBe('processed');
    expect(await run({}, undefined)).toBe('processed');
    expect(await run({}, null)).toBe('processed');
    expect(runs).toBe(4);
  });

  it('a claim that is never completed (worker crash mid-handler) expires after the in-flight TTL so the redelivery runs; a completed job stays deduplicated for the full TTL (B-12)', async () => {
    let now = 5_000_000;
    const store = new MemoryProcessedJobStore(() => now);
    let runs = 0;
    // First delivery "crashes": the handler never returns, so neither release nor complete happens.
    expect(await store.claim('exports', 'job-crash', 60)).toBe(true);
    const run = withIdempotency('exports', async () => { runs++; }, { store, ttlSeconds: 86_400, inFlightSeconds: 60 });
    expect(await run({}, 'job-crash')).toBe('skipped_duplicate'); // still in flight
    now += 61_000;
    expect(await run({}, 'job-crash')).toBe('processed'); // redelivery after the crashed claim expired
    expect(runs).toBe(1);
    now += 3600_000;
    expect(await run({}, 'job-crash')).toBe('skipped_duplicate'); // completion marker outlives the in-flight TTL
    now += 86_400_000;
    expect(await run({}, 'job-crash')).toBe('processed'); // and expires with the completion TTL
    expect(runs).toBe(2);
  });

  it('redis store writes an in-flight claim with NX and a completion marker without NX', async () => {
    const calls: string[] = [];
    const fake = {
      set: async (k: string, v: string, _ex: 'EX', s: number, nx?: 'NX') => { calls.push(`${nx ?? 'SET'} ${v} ${s}`); return 'OK'; },
      del: async () => 1, quit: async () => 'OK', disconnect: () => {},
    };
    const store = new RedisProcessedJobStore(fake);
    const run = withIdempotency('q', async () => {}, { store, ttlSeconds: 1000, inFlightSeconds: 30 });
    expect(await run({}, 'j')).toBe('processed');
    expect(calls).toEqual(['NX in_flight 30', 'SET done 1000']);
  });

  it('fails open when the store errors, and logs it', async () => {
    const warnings: string[] = [];
    const broken = { kind: 'redis' as const, claim: async () => { throw new Error('ECONNREFUSED'); }, complete: async () => { throw new Error('ECONNREFUSED'); }, release: async () => {} };
    let runs = 0;
    const run = withIdempotency('q', async () => { runs++; }, { store: broken, logger: { info: () => {}, warn: (_o, m) => warnings.push(m) } });
    expect(await run({}, 'x')).toBe('processed');
    expect(runs).toBe(1);
    expect(warnings[0]).toMatch(/store unavailable/);
  });

  it('redis store uses SET NX EX and DEL', async () => {
    const calls: string[] = [];
    const keys = new Set<string>();
    const fake = {
      set: async (k: string, _v: string, _ex: 'EX', _s: number, _nx: 'NX') => { calls.push(`set ${k}`); if (keys.has(k)) return null; keys.add(k); return 'OK'; },
      del: async (k: string) => { calls.push(`del ${k}`); return keys.delete(k) ? 1 : 0; },
      quit: async () => 'OK',
      disconnect: () => {},
    };
    const store = new RedisProcessedJobStore(fake);
    expect(await store.claim('q', '1', 10)).toBe(true);
    expect(await store.claim('q', '1', 10)).toBe(false);
    await store.release('q', '1');
    expect(await store.claim('q', '1', 10)).toBe(true);
    expect(calls).toEqual(['set bolar:jobs:processed:q:1', 'set bolar:jobs:processed:q:1', 'del bolar:jobs:processed:q:1', 'set bolar:jobs:processed:q:1']);
  });

  it('memory driver is selected explicitly or when redis is unreachable in auto mode', async () => {
    expect((await createProcessedJobStore('redis://localhost:6379', 'memory')).kind).toBe('memory');
    const warned: string[] = [];
    const s = await createProcessedJobStore('redis://127.0.0.1:1', 'auto', { info: () => {}, warn: (_o, m) => warned.push(m) });
    expect(s.kind).toBe('memory');
    expect(warned.some((m) => /redis unavailable/.test(m))).toBe(true);
  });
});
