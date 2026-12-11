export type Provider = 'google' | 'github';
export interface AccountUser { id: string; name: string; email: string; emailVerified: boolean; image: string | null }
export interface Account { user: AccountUser; providers: Provider[]; expiresAt: string }
export type AccountStatus = 'checking' | 'guest' | 'authenticated' | 'unavailable';

// Keep only identity already verified in this page, never identity from storage.
export async function checkAccount(previous: Account | null, fetcher: typeof fetch, signal: AbortSignal): Promise<{ status: AccountStatus; account: Account | null }> {
  try {
    const response = await fetcher('/api/me', { credentials: 'include', cache: 'no-store', signal });
    if (response.status === 401) return { status: 'guest', account: null };
    if (!response.ok) throw new Error();
    return { status: 'authenticated', account: await response.json() as Account };
  } catch { return { status: 'unavailable', account: previous }; }
}
