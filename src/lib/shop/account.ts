import { api } from "../api";
import { createStore } from "./store";

/**
 * Customer accounts: sign up, sign in, profile, saved addresses and the wishlist, backed by the
 * Santalum-B API. The session is an httpOnly cookie; the signed-in customer is cached in this
 * browser so pages render at once, and refreshed from the API on every page load.
 *
 * Profile, address and wishlist changes apply to the cache at once and are then sent to the API;
 * the API's answer replaces the cache, so the server always wins.
 */

export type Address = {
  id: string;
  label: string; // "Home", "Office"
  name: string;
  phone: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  pin: string;
  isDefault?: boolean;
};

export type User = {
  id: string;
  name: string;
  email: string;
  phone: string;
  createdAt: number;
  addresses: Address[];
  wishlist: string[];
  newsletter: boolean;
};

const me = createStore<User | null>("santalum-me", null, (r) => (r && typeof r === "object" ? (r as User) : null));
const guestWishlist = createStore<string[]>("santalum-wishlist", [], (r) => (Array.isArray(r) ? (r as string[]) : []));

type UserResponse = { user: User };

/* Refresh the cached customer from the API once per page load. */
let refreshed = false;
function refresh() {
  if (refreshed || typeof window === "undefined") return;
  refreshed = true;
  void api<UserResponse>("GET", "/v1/me").then((r) => {
    if (r.ok) me.set(r.data.user);
    else if (r.error.status === 401) me.set(null);
  });
}

/* Changes go to the API one at a time, in order, and each answer replaces the cache. */
let queue: Promise<unknown> = Promise.resolve();
function send(method: string, path: string, body?: unknown) {
  queue = queue.then(async () => {
    const r = await api<UserResponse>(method, path, body);
    if (r.ok && r.data?.user) me.set(r.data.user);
    else if (!r.ok && r.error.status === 401) me.set(null);
    else if (!r.ok) {
      refreshed = false;
      refresh(); // put the cache back to what the server has
    }
  });
  return queue;
}

/* ---------- validation, shared so every form says the same thing ---------- */
export const validate = {
  name: (v: string) => (v.trim().length >= 2 ? null : "Please enter your name."),
  email: (v: string) => (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim()) ? null : "Please enter a valid email address."),
  phone: (v: string) => (/^(\+?91[\s-]?)?[6-9]\d{9}$/.test(v.replace(/\s/g, "")) ? null : "Please enter a 10-digit Indian mobile number."),
  password: (v: string) => (v.length >= 8 ? null : "Use at least 8 characters."),
  pin: (v: string) => (/^[1-9]\d{5}$/.test(v.trim()) ? null : "Please enter a 6-digit PIN code."),
};

export type Result = { ok: true; user: User } | { ok: false; error: string; field?: "name" | "email" | "phone" | "password" };

/* ---------- session ---------- */

/** The signed-in customer, or null. Always null during server render and hydration. */
export function useUser(): User | null {
  refresh();
  return me.use();
}

export function getUser(): User | null {
  refresh();
  return me.get();
}

type FieldName = "name" | "email" | "phone" | "password";
const asField = (f?: string): FieldName | undefined => (f === "name" || f === "email" || f === "phone" || f === "password" ? f : undefined);

/** After sign-in: save anything put on the wishlist while signed out. */
async function mergeGuestWishlist(user: User): Promise<User> {
  const extra = guestWishlist.get().filter((slug) => !user.wishlist.includes(slug));
  guestWishlist.set([]);
  let u = user;
  for (const slug of extra) {
    const r = await api<UserResponse>("PUT", `/v1/me/wishlist/${encodeURIComponent(slug)}`);
    if (r.ok) u = r.data.user;
  }
  return u;
}

export async function signUp(input: { name: string; email: string; phone: string; password: string; newsletter?: boolean }): Promise<Result> {
  for (const f of ["name", "email", "phone", "password"] as const) {
    const err = validate[f](input[f]);
    if (err) return { ok: false, error: err, field: f };
  }
  const r = await api<UserResponse>("POST", "/v1/auth/signup", {
    name: input.name.trim(),
    email: input.email.trim().toLowerCase(),
    phone: input.phone.replace(/\s/g, ""),
    password: input.password,
    newsletter: !!input.newsletter,
  });
  if (!r.ok) return { ok: false, error: r.error.message, field: asField(r.error.field) };
  const user = await mergeGuestWishlist(r.data.user);
  me.set(user);
  refreshed = true;
  return { ok: true, user };
}

export async function signIn(input: { email: string; password: string }): Promise<Result> {
  const r = await api<UserResponse>("POST", "/v1/auth/signin", { email: input.email.trim().toLowerCase(), password: input.password });
  if (!r.ok) return { ok: false, error: r.error.message, field: asField(r.error.field) };
  const user = await mergeGuestWishlist(r.data.user);
  me.set(user);
  refreshed = true;
  return { ok: true, user };
}

export function signOut() {
  me.set(null);
  void api("POST", "/v1/auth/signout");
}

function patchCached(fn: (u: User) => User) {
  const u = me.get();
  if (u) me.set(fn(u));
}

export function updateProfile(patch: Partial<Pick<User, "name" | "phone" | "newsletter">>) {
  patchCached((u) => ({ ...u, ...patch }));
  void send("PATCH", "/v1/me", patch);
}

/**
 * Saves an address and returns it at once. A new address gets its final id here (a UUID the
 * API keeps), so the id a page holds on to stays valid after the API answers.
 */
export function saveAddress(a: Omit<Address, "id"> & { id?: string }): Address {
  const u = me.get();
  const isNew = !a.id || !u?.addresses.some((x) => x.id === a.id);
  const addr: Address = { ...a, id: a.id ?? crypto.randomUUID() };
  patchCached((u) => {
    let list = u.addresses.some((x) => x.id === addr.id) ? u.addresses.map((x) => (x.id === addr.id ? addr : x)) : [...u.addresses, addr];
    if (addr.isDefault || list.length === 1) list = list.map((x) => ({ ...x, isDefault: x.id === addr.id }));
    return { ...u, addresses: list };
  });
  const body = { id: addr.id, label: addr.label, name: addr.name, phone: addr.phone, line1: addr.line1, line2: addr.line2 ?? "", city: addr.city, state: addr.state, pin: addr.pin, isDefault: !!addr.isDefault };
  void send(isNew ? "POST" : "PUT", isNew ? "/v1/me/addresses" : `/v1/me/addresses/${addr.id}`, body);
  return addr;
}

export function removeAddress(id: string) {
  patchCached((u) => {
    const list = u.addresses.filter((x) => x.id !== id);
    if (list.length && !list.some((x) => x.isDefault)) list[0] = { ...list[0], isDefault: true };
    return { ...u, addresses: list };
  });
  void send("DELETE", `/v1/me/addresses/${id}`);
}

/* ---------- wishlist: works signed in or out ---------- */
export function useWishlist(): string[] {
  const user = useUser();
  const guest = guestWishlist.use();
  return user ? user.wishlist : guest;
}

export function toggleWishlist(slug: string) {
  const u = me.get();
  if (!u) {
    guestWishlist.set((w) => (w.includes(slug) ? w.filter((s) => s !== slug) : [...w, slug]));
    return;
  }
  const has = u.wishlist.includes(slug);
  patchCached((x) => ({ ...x, wishlist: has ? x.wishlist.filter((s) => s !== slug) : [...x.wishlist, slug] }));
  void send(has ? "DELETE" : "PUT", `/v1/me/wishlist/${encodeURIComponent(slug)}`);
}

/** Indian states and union territories, for address forms. */
export const STATES = [
  "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chhattisgarh", "Goa", "Gujarat", "Haryana", "Himachal Pradesh",
  "Jharkhand", "Karnataka", "Kerala", "Madhya Pradesh", "Maharashtra", "Manipur", "Meghalaya", "Mizoram", "Nagaland", "Odisha",
  "Punjab", "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana", "Tripura", "Uttar Pradesh", "Uttarakhand", "West Bengal",
  "Andaman and Nicobar Islands", "Chandigarh", "Dadra and Nagar Haveli and Daman and Diu", "Delhi", "Jammu and Kashmir",
  "Ladakh", "Lakshadweep", "Puducherry",
];
