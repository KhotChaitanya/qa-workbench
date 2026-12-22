// Staging reachability for "Validate" (FRS FR-01 AC6): HTTP status < 500 counts as reachable.
// Only called for URLs that already passed the allowed-domain and blocked-domain rules. Redirects are
// never followed (a staging URL redirecting to production must not be fetched), and the body is not read.

export interface Reachability {
  name: string;
  url: string;
  ok: boolean;
  /** HTTP status, when the server answered. */
  status?: number;
  /** Why it is not reachable (network error, timeout or status >= 500). */
  error?: string;
}

export type FetchLike = (url: string, init: { method: string; redirect: 'manual'; signal: AbortSignal }) => Promise<{ status: number; body?: { cancel(): Promise<void> } | null }>;

export async function checkReachable(urls: readonly { name: string; url: string }[], fetchImpl: FetchLike = fetch as unknown as FetchLike, timeoutMs = 10_000): Promise<Reachability[]> {
  return Promise.all(
    urls.map(async ({ name, url }): Promise<Reachability> => {
      try {
        const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
        await res.body?.cancel().catch(() => undefined);
        // A manual redirect may surface as status 0 (opaque); it still means the server answered.
        if (res.status < 500) return { name, url, ok: true, status: res.status };
        return { name, url, ok: false, status: res.status, error: `HTTP ${res.status}` };
      } catch (e) {
        const err = e as Error & { cause?: { code?: string } };
        const reason = err.name === 'TimeoutError' || err.name === 'AbortError' ? `no answer within ${Math.round(timeoutMs / 1000)} s` : (err.cause?.code ?? err.message);
        return { name, url, ok: false, error: reason };
      }
    }),
  );
}
