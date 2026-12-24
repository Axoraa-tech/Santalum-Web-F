/**
 * Client for Santalum-B. The session is an httpOnly cookie set by the API, so every call sends
 * credentials. Set NEXT_PUBLIC_API_URL to the API's origin (default http://localhost:8080).
 * In production keep the API on the same site (e.g. api.santalum.in for santalum.in) so the
 * cookie stays first-party.
 */
export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8080").replace(/\/$/, "");

export type ApiError = { code: string; message: string; field?: string; status: number };
export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

const OFFLINE: Omit<ApiError, "status"> = { code: "offline", message: "We couldn't reach the shop. Check your connection and try again." };

export async function api<T>(method: string, path: string, body?: unknown): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(API_URL + path, {
      method,
      credentials: "include",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    return { ok: false, error: { ...OFFLINE, status: 0 } };
  }
  if (res.status === 204) return { ok: true, data: undefined as T };
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    // empty or non-JSON body
  }
  if (!res.ok) {
    const e = (json as { error?: Omit<ApiError, "status"> } | null)?.error;
    return { ok: false, error: { code: e?.code ?? "error", message: e?.message ?? "Something went wrong. Please try again.", field: e?.field, status: res.status } };
  }
  return { ok: true, data: json as T };
}
