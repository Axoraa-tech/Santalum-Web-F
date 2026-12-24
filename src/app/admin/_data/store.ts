import { useEffect, useMemo, useSyncExternalStore } from "react";
import { api } from "@/lib/api";
import { CONTENT } from "@/lib/shop/content";
import type { OrderLine } from "@/lib/shop/orders";
import { featured, getProduct, PRODUCTS, type Product, type Wood } from "@/lib/shop/products";
import { allSeededReviews, seededQuestions, type Question, type Reply, type Review } from "@/lib/shop/reviews-data";
import { createStore } from "@/lib/shop/store";
import { PHOTOS, type PhotoRef } from "@/lib/photos";
import { buildMock, DEFAULT_SETTINGS, defaultContent, HOUR, optionsOf, stockKey } from "./mock";
import type {
  AdminCoupon,
  AdminCustomer,
  AdminOrder,
  AdminSession,
  AdminStatus,
  ContentDraft,
  CustomerAddress,
  CustomerStats,
  EventKind,
  ModerationState,
  ProductDraft,
  ProductStatus,
  Settings,
  Staff,
  StaffRole,
  StockAdjustment,
  TimelineEvent,
} from "./types";

/**
 * The admin's state, read from and written to Santalum-B (/v1/admin/...).
 *
 * Staff sign in with their own email and password; the session is an httpOnly cookie. Data is
 * held in memory only (nothing about customers is written to this browser's storage) and reloaded
 * when a view mounts. Every change goes to the API, and the affected lists are reloaded from it.
 *
 * Still kept in this browser, because Santalum-B has no endpoint for them yet: home page content,
 * per-option low-stock thresholds, replies to reviews, featured reviews and answers to questions.
 * Site traffic on the dashboards is still sample data.
 */

/* ---------- in-memory stores ---------- */
type Mem<T> = { get: () => T; set: (v: T) => void; subscribe: (cb: () => void) => () => void };
function mem<T>(initial: T): Mem<T> {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(v) {
      value = v;
      subs.forEach((f) => f());
    },
    subscribe(cb) {
      subs.add(cb);
      return () => subs.delete(cb);
    },
  };
}
const useMem = <T,>(m: Mem<T>) => useSyncExternalStore(m.subscribe, m.get, m.get);

const obj = <T,>(r: unknown, fallback: T): T => (r && typeof r === "object" ? (r as T) : fallback);

/* ---------- session ---------- */
export const sessionStore = createStore<AdminSession | null>("santalum-admin-session", null);

type ApiStaff = { id: string; name: string; email: string; role: string };

let sessionChecked = false;
function checkSession() {
  if (sessionChecked || typeof window === "undefined" || !sessionStore.get()) return;
  sessionChecked = true;
  void api<{ staff: ApiStaff }>("GET", "/v1/admin/me").then((r) => {
    if (!r.ok && r.error.status === 401) sessionStore.set(null);
  });
}

export function useSession() {
  checkSession();
  return sessionStore.use();
}

/** Resolves to an error message, or null once signed in. */
export async function adminSignIn(email: string, password: string): Promise<string | null> {
  const r = await api<{ staff: ApiStaff }>("POST", "/v1/admin/auth/signin", { email: email.trim().toLowerCase(), password });
  if (!r.ok) return r.error.message;
  sessionStore.set({ email: r.data.staff.email, name: r.data.staff.name, at: Date.now() });
  sessionChecked = true;
  return null;
}
export function adminSignOut() {
  sessionStore.set(null);
  void api("POST", "/v1/admin/auth/signout");
}

/** GET from the admin API. A 401 ends the session, so the admin's gate shows the sign-in page. */
async function get<T>(path: string): Promise<T | null> {
  const r = await api<T>("GET", path);
  if (r.ok) return r.data;
  if (r.error.status === 401) sessionStore.set(null);
  return null;
}

/** A change. Failures are shown to the staff member; resolves to the error message or null. */
async function change(method: string, path: string, body: unknown, ...reload: Array<(force: boolean) => Promise<void>>): Promise<string | null> {
  const r = await api(method, path, body);
  if (!r.ok) {
    if (r.error.status === 401) sessionStore.set(null);
    else window.alert(r.error.message);
    return r.error.message;
  }
  await Promise.all(reload.map((f) => f(true)));
  return null;
}

/** A list loaded from the API: at most once every 15 s unless forced, and only when signed in. */
function remote<T>(initial: T, fetcher: () => Promise<T | null>) {
  const m = mem(initial);
  let last = 0;
  let pending: Promise<void> | null = null;
  async function load(force = false) {
    if (pending) return pending;
    if (!force && Date.now() - last < 15_000) return;
    last = Date.now();
    pending = fetcher()
      .then((v) => {
        if (v !== null) m.set(v);
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  }
  function use(): T {
    const session = sessionStore.use();
    useEffect(() => {
      if (session) void load();
    }, [session]);
    return useMem(m);
  }
  return { m, load, use };
}

/* ---------- clock ---------- */
const subscribeMinute = (cb: () => void) => {
  const t = window.setInterval(cb, 60_000);
  return () => window.clearInterval(t);
};
/** Minute clock. 0 on the server; admin data is only rendered in the browser (see Gate). */
export function useNow(): number {
  return useSyncExternalStore(
    subscribeMinute,
    () => Math.floor(Date.now() / 60_000) * 60_000,
    () => 0,
  );
}
/** Sample data. Only `traffic` is still used: the shop has no analytics yet. */
export function useMock() {
  const now = useNow();
  const hour = Math.floor(now / HOUR) * HOUR;
  return useMemo(() => buildMock(hour), [hour]);
}

/* ---------- orders ---------- */
type ApiOrder = {
  id: string;
  userId: string;
  name: string;
  email: string;
  phone: string;
  placedAt: number;
  lines: OrderLine[];
  subtotal: number;
  shipping: number;
  codFee: number;
  discount: number;
  coupon?: string;
  total: number;
  address: AdminOrder["address"];
  delivery: AdminOrder["delivery"];
  payment: AdminOrder["payment"];
  paymentState: AdminOrder["paymentState"];
  paymentRef?: string;
  refunded: number;
  giftNote?: string;
  status: AdminStatus;
  courier?: { name: string; awb: string };
  cancelReason?: string;
  returnReason?: string;
  timeline: { at: number; kind: string; text: string; by?: string }[];
};

const EVENT_KINDS = new Set<EventKind>(["placed", "confirmed", "packed", "shipped", "delivered", "cancelled", "return-requested", "returned", "refund", "awb", "note"]);

function fromApiOrder(o: ApiOrder): AdminOrder {
  return {
    id: o.id,
    source: "live",
    customerId: o.userId,
    name: o.name,
    email: o.email,
    phone: o.phone,
    placedAt: o.placedAt,
    lines: o.lines ?? [],
    subtotal: o.subtotal,
    shipping: o.shipping + (o.codFee ?? 0),
    discount: o.discount ?? 0,
    coupon: o.coupon || undefined,
    total: o.total,
    address: o.address,
    delivery: o.delivery,
    payment: o.payment,
    paymentState: o.paymentState,
    paymentRef: o.paymentRef || (o.payment === "cod" ? "Cash on delivery" : o.paymentState === "pending" ? "Awaiting payment" : ""),
    refunded: o.refunded ?? 0,
    giftNote: o.giftNote || undefined,
    status: o.status,
    courier: o.courier?.awb ? o.courier : undefined,
    timeline: (o.timeline ?? []).map((e): TimelineEvent => ({ at: e.at, kind: EVENT_KINDS.has(e.kind as EventKind) ? (e.kind as EventKind) : "note", text: e.text, ...(e.by ? { by: e.by } : {}) })),
    returnReason: o.returnReason || undefined,
    cancelReason: o.cancelReason || undefined,
    woods: [...new Set((o.lines ?? []).map((l) => l.wood))],
  };
}

/** Pages through an admin list (the API returns at most 200 at a time). */
async function all<T>(path: string, key: string, maxPages = 10): Promise<T[] | null> {
  const out: T[] = [];
  for (let p = 0; p < maxPages; p++) {
    const sep = path.includes("?") ? "&" : "?";
    const page = await get<Record<string, T[]>>(`${path}${sep}limit=200&offset=${p * 200}`);
    if (!page) return p === 0 ? null : out;
    const rows = page[key] ?? [];
    out.push(...rows);
    if (rows.length < 200) break;
  }
  return out;
}

const ordersRemote = remote<AdminOrder[]>([], async () => {
  const rows = await all<ApiOrder>("/v1/admin/orders", "orders");
  return rows && rows.map(fromApiOrder);
});

export function useOrders(): AdminOrder[] {
  return ordersRemote.use();
}

export function useOrder(id: string) {
  const list = useOrders();
  return useMemo(() => list.find((o) => o.id === id), [list, id]);
}

export const NEXT_STAGE: Partial<Record<AdminStatus, { to: AdminStatus; label: string; text: string }>> = {
  new: { to: "confirmed", label: "Confirm order", text: "Confirmed, pieces matched to batch records" },
  confirmed: { to: "packed", label: "Mark packed", text: "Packed in linen with the batch records" },
  packed: { to: "shipped", label: "Mark shipped", text: "Handed to the courier" },
  shipped: { to: "delivered", label: "Mark delivered", text: "Delivered, signed for at the address" },
};

const orderPath = (o: AdminOrder, what: string) => `/v1/admin/orders/${encodeURIComponent(o.id)}/${what}`;
const afterOrder = [ordersRemote.load, (f: boolean) => productsRemote.load(f), (f: boolean) => stockLogRemote.load(f)];

export const orderActions = {
  advance(o: AdminOrder) {
    const next = NEXT_STAGE[o.status];
    if (!next) return Promise.resolve(null);
    return change("POST", orderPath(o, "status"), { status: next.to }, ordersRemote.load);
  },
  setAwb(o: AdminOrder, courier: { name: string; awb: string }, ship: boolean) {
    return change("POST", orderPath(o, "status"), ship ? { status: "shipped", courier } : { courier }, ordersRemote.load);
  },
  cancel(o: AdminOrder, reason: string) {
    return change("POST", orderPath(o, "status"), { status: "cancelled", reason }, ...afterOrder);
  },
  refund(o: AdminOrder, amount: number, note: string) {
    return change("POST", orderPath(o, "refund"), { amount, note }, ordersRemote.load);
  },
  approveReturn(o: AdminOrder) {
    return change("POST", orderPath(o, "status"), { status: "returned" }, ...afterOrder);
  },
  note(o: AdminOrder, body: string) {
    return change("POST", orderPath(o, "notes"), { text: body }, ordersRemote.load);
  },
};

/* ---------- customers ---------- */
type ApiCustomer = {
  id: string;
  name: string;
  email: string;
  phone: string;
  city: string | null;
  state: string | null;
  tags: string[] | null;
  newsletter: boolean;
  createdAt: number;
  orders: number;
  ltv: number;
  lastOrderAt: number | null;
  firstOrderAt: number | null;
  addresses: CustomerAddress[];
  wishlist: string[];
};

export function statsFor(orders: AdminOrder[]): CustomerStats {
  const live = orders.filter((o) => o.status !== "cancelled");
  const ltv = live.reduce((s, o) => s + o.total - o.refunded, 0);
  const times = orders.map((o) => o.placedAt);
  return { orders: live.length, ltv, aov: live.length ? Math.round(ltv / live.length) : 0, lastOrderAt: times.length ? Math.max(...times) : null, firstOrderAt: times.length ? Math.min(...times) : null };
}

export type CustomerRow = AdminCustomer & CustomerStats;

const customersRemote = remote<CustomerRow[]>([], async () => {
  const rows = await all<ApiCustomer>("/v1/admin/customers", "customers");
  return (
    rows &&
    rows.map((c) => {
      const def = c.addresses?.find((a) => a.isDefault) ?? c.addresses?.[0];
      return {
        id: c.id,
        source: "live" as const,
        name: c.name,
        email: c.email,
        phone: c.phone,
        city: c.city || def?.city || "",
        state: c.state || def?.state || "",
        createdAt: c.createdAt,
        addresses: c.addresses ?? [],
        tags: c.tags ?? [],
        newsletter: c.newsletter,
        wishlist: c.wishlist ?? [],
        orders: c.orders,
        ltv: c.ltv,
        aov: c.orders ? Math.round(c.ltv / c.orders) : 0,
        lastOrderAt: c.lastOrderAt,
        firstOrderAt: c.firstOrderAt,
      };
    })
  );
});

export function useCustomers(): CustomerRow[] {
  return customersRemote.use();
}

/* Notes on a customer are CRM activities of kind "note". */
type CustomerNote = { at: number; body: string; by: string };
const notes = mem<Record<string, CustomerNote[]>>({});
const EMPTY_NOTES: CustomerNote[] = [];

async function loadNotes(id: string) {
  const r = await get<{ activities: { kind: string; body: string; by: string; createdAt: number }[] }>(`/v1/admin/activities?customer=${encodeURIComponent(id)}`);
  if (!r) return;
  notes.set({ ...notes.get(), [id]: r.activities.filter((a) => a.kind === "note").map((a) => ({ at: a.createdAt, body: a.body, by: a.by })) });
}

export function useCustomerNotes(id: string) {
  const session = sessionStore.use();
  useEffect(() => {
    if (session && id) void loadNotes(id);
  }, [session, id]);
  return useMem(notes)[id] ?? EMPTY_NOTES;
}

export function addCustomerNote(id: string, body: string) {
  return change("POST", "/v1/admin/activities", { customerId: id, kind: "note", body }, () => loadNotes(id));
}

/* ---------- products ---------- */
type ApiProduct = {
  slug: string;
  wood: Wood;
  name: string;
  category: ProductDraft["category"];
  optionName: string;
  options: { id: string; label: string; price: number; stock: number }[];
  photos: { id: string; alt?: string; tone?: string }[];
  short: string;
  story: string[];
  details: { label: string; value: string }[];
  care: string;
  badge?: string;
  edition?: { size: number; left: number };
  featured: boolean;
  counterpart?: string;
  status: ProductStatus;
  seoTitle: string;
  seoDescription: string;
  updatedAt: number;
};

const productsRemote = remote<ApiProduct[]>([], async () => {
  const r = await get<{ products: ApiProduct[] }>("/v1/admin/products");
  return r && r.products;
});

export const PHOTO_LIST: PhotoRef[] = Object.values(PHOTOS);
const PHOTO_BY_ID = new Map(PHOTO_LIST.map((p) => [p.id, p]));
export const photoById = (id: string): PhotoRef => PHOTO_BY_ID.get(id) ?? { id, alt: "" };

/** A product from the code catalogue as an editable draft (stock 0: stock comes from the API). */
export function toDraft(p: Product): ProductDraft {
  return {
    slug: p.slug,
    wood: p.wood,
    name: p.name,
    category: p.category,
    optionName: p.options?.name ?? "",
    options: optionsOf(p).map((o) => ({ id: o.id, label: o.label, price: o.price, stock: 0 })),
    photos: p.shots.map((s) => ({ id: s.photo.id, tone: s.tone })),
    short: p.short,
    story: p.story.join("\n\n"),
    details: p.details.map((d) => ({ ...d })),
    care: p.care,
    badge: p.badge ?? "",
    editionSize: p.edition?.size ?? null,
    editionLeft: p.edition?.left ?? null,
    featured: !!p.featured,
    status: "active",
    seoTitle: `${p.name} · Santalum Maison`,
    seoDescription: p.short,
  };
}

function fromApiProduct(p: ApiProduct): ProductDraft {
  return {
    slug: p.slug,
    wood: p.wood,
    name: p.name,
    category: p.category,
    optionName: p.optionName ?? "",
    options: (p.options ?? []).map((o) => ({ ...o })),
    photos: (p.photos ?? []).map((x) => ({ id: x.id, ...(x.tone ? { tone: x.tone as ProductDraft["photos"][number]["tone"] } : {}) })),
    short: p.short ?? "",
    story: (p.story ?? []).join("\n\n"),
    details: (p.details ?? []).map((d) => ({ ...d })),
    care: p.care ?? "",
    badge: (p.badge ?? "") as ProductDraft["badge"],
    editionSize: p.edition?.size ?? null,
    editionLeft: p.edition?.left ?? null,
    featured: !!p.featured,
    status: p.status,
    seoTitle: p.seoTitle ?? "",
    seoDescription: p.seoDescription ?? "",
    updatedAt: p.updatedAt,
  };
}

function toApiProduct(d: ProductDraft, counterpart?: string) {
  return {
    slug: d.slug,
    wood: d.wood,
    name: d.name,
    category: d.category,
    optionName: d.optionName,
    options: d.options.map((o) => ({ id: o.id, label: o.label, price: o.price, stock: Math.max(0, o.stock) })),
    photos: d.photos.map((x) => ({ id: x.id, alt: photoById(x.id).alt, tone: x.tone ?? "" })),
    short: d.short,
    story: d.story
      .split(/\n\s*\n/)
      .map((s) => s.trim())
      .filter(Boolean),
    details: d.details.filter((x) => x.label.trim() || x.value.trim()),
    care: d.care,
    badge: d.badge,
    edition: d.editionSize ? { size: d.editionSize, left: d.editionLeft ?? d.editionSize } : null,
    featured: d.featured,
    counterpart: counterpart ?? "",
    status: d.status,
    seoTitle: d.seoTitle,
    seoDescription: d.seoDescription,
  };
}

export function blankDraft(wood: Wood = "red"): ProductDraft {
  return {
    slug: "",
    wood,
    name: "",
    category: wood === "red" ? "beads" : "oil",
    optionName: "",
    options: [{ id: "standard", label: "Standard", price: 0, stock: 0 }],
    photos: [],
    short: "",
    story: "",
    details: [{ label: "", value: "" }],
    care: wood === "red" ? PRODUCTS[0].care : PRODUCTS.find((p) => p.wood === "white")!.care,
    badge: "New",
    editionSize: null,
    editionLeft: null,
    featured: false,
    status: "draft",
    seoTitle: "",
    seoDescription: "",
  };
}

export type ProductRow = ProductDraft & {
  /** Not in the code catalogue: added in the admin. */
  custom: boolean;
  /** Always false: edits are saved to the API, there is no local copy to tell apart. */
  edited: boolean;
  stockTotal: number;
  stock: StockState;
  priceMin: number;
  priceMax: number;
  rating: { avg: number; count: number };
};

export function useProducts(): ProductRow[] {
  const list = productsRemote.use();
  const stock = useStock();
  const reviews = useReviews();
  return useMemo(() => {
    const ratings = new Map<string, { sum: number; count: number }>();
    for (const r of reviews.reviews) {
      if (r.state !== "published") continue;
      const x = ratings.get(r.slug) ?? { sum: 0, count: 0 };
      x.sum += r.rating;
      x.count++;
      ratings.set(r.slug, x);
    }
    return list.map((p) => {
      const d = fromApiProduct(p);
      const states = d.options.map((o) => stockState(o.stock, stock.thresholds[stockKey(d.slug, o.id)] ?? stock.defaultThreshold));
      const prices = d.options.map((o) => o.price);
      const r = ratings.get(d.slug);
      return {
        ...d,
        custom: !getProduct(d.slug),
        edited: false,
        stockTotal: d.options.reduce((s, o) => s + o.stock, 0),
        stock: states.length && states.every((s) => s === "out") ? "out" : states.some((s) => s !== "in") ? "low" : "in",
        priceMin: prices.length ? Math.min(...prices) : 0,
        priceMax: prices.length ? Math.max(...prices) : 0,
        rating: r ? { avg: Math.round((r.sum / r.count) * 10) / 10, count: r.count } : { avg: 0, count: 0 },
      } satisfies ProductRow;
    });
  }, [list, stock, reviews]);
}

/**
 * Saves the product. Stock on existing options is changed through stock adjustments, so the
 * change is logged with who made it.
 */
export async function saveProduct(d: ProductDraft, isNew: boolean): Promise<string | null> {
  const before = productsRemote.m.get().find((p) => p.slug === d.slug);
  const body = toApiProduct(d, before?.counterpart);
  const r = await api(isNew ? "POST" : "PUT", isNew ? "/v1/admin/products" : `/v1/admin/products/${encodeURIComponent(d.slug)}`, body);
  if (!r.ok) {
    if (r.error.status === 401) sessionStore.set(null);
    else window.alert(r.error.message);
    return r.error.message;
  }
  if (!isNew && before) {
    for (const o of d.options) {
      const was = before.options.find((x) => x.id === o.id);
      const delta = was ? Math.max(0, o.stock) - was.stock : 0;
      if (delta) await api("POST", `/v1/admin/products/${encodeURIComponent(d.slug)}/stock`, { option: o.id, delta, reason: "Edited in the product editor" });
    }
  }
  await Promise.all([productsRemote.load(true), stockLogRemote.load(true)]);
  return null;
}

export async function setProductStatus(slugs: string[], status: ProductStatus, rows: ProductRow[]) {
  for (const slug of slugs) {
    const row = rows.find((r) => r.slug === slug);
    if (!row) continue;
    const before = productsRemote.m.get().find((p) => p.slug === slug);
    const r = await api("PUT", `/v1/admin/products/${encodeURIComponent(slug)}`, toApiProduct({ ...row, status }, before?.counterpart));
    if (!r.ok) {
      window.alert(r.error.message);
      break;
    }
  }
  await productsRemote.load(true);
}

/** Puts a product back to how the code catalogue has it (stock is left as it is). */
export function revertProduct(slug: string) {
  const p = getProduct(slug);
  if (!p) return Promise.resolve(null);
  const before = productsRemote.m.get().find((x) => x.slug === slug);
  return change("PUT", `/v1/admin/products/${encodeURIComponent(slug)}`, toApiProduct(toDraft(p), before?.counterpart), productsRemote.load);
}

/** Products are never deleted (orders point at them): an added product is archived instead. */
export function deleteCreated(slug: string) {
  const before = productsRemote.m.get().find((x) => x.slug === slug);
  if (!before) return Promise.resolve(null);
  return change("PUT", `/v1/admin/products/${encodeURIComponent(slug)}`, toApiProduct({ ...fromApiProduct(before), status: "archived" }, before.counterpart), productsRemote.load);
}

/* ---------- stock ---------- */
const thresholdStore = createStore<Record<string, number>>("santalum-admin-thresholds", {}, (r) => obj(r, {}));

const stockLogRemote = remote<StockAdjustment[]>([], async () => {
  const rows = await all<{ slug: string; option: string; delta: number; reason: string; by: string; at: number }>("/v1/admin/stock/adjustments", "adjustments", 1);
  return rows && rows.map((a) => ({ at: a.at, key: stockKey(a.slug, a.option), delta: a.delta, reason: a.reason, by: a.by }));
});

export function useStock() {
  const list = productsRemote.use();
  const log = stockLogRemote.use();
  const thresholds = thresholdStore.use();
  const settings = useSettingsRaw();
  const defaultThreshold = Number((settings.inventory as { lowStockAt?: number } | undefined)?.lowStockAt ?? 3);
  return useMemo(() => {
    const levels: Record<string, number> = {};
    const t: Record<string, number> = {};
    for (const p of list) {
      for (const o of p.options ?? []) {
        const k = stockKey(p.slug, o.id);
        levels[k] = o.stock;
        t[k] = thresholds[k] ?? defaultThreshold;
      }
    }
    return { levels, thresholds: t, log, defaultThreshold };
  }, [list, log, thresholds, defaultThreshold]);
}

export function adjustStock(key: string, delta: number, reason: string) {
  const [slug, option] = key.split("::");
  return change("POST", `/v1/admin/products/${encodeURIComponent(slug)}/stock`, { option, delta, reason }, productsRemote.load, stockLogRemote.load);
}

/** Kept in this browser: Santalum-B has one shop-wide low-stock level (Settings → inventory). */
export function setThreshold(key: string, n: number) {
  thresholdStore.set((s) => ({ ...s, [key]: Math.max(0, n) }));
}

export type StockState = "in" | "low" | "out";
export function stockState(level: number, threshold: number): StockState {
  return level <= 0 ? "out" : level <= threshold ? "low" : "in";
}

/* ---------- reviews ---------- */
export type AdminReview = Review & {
  state: ModerationState;
  featured: boolean;
  reply?: { body: string; at: number; edited: boolean };
  source: "seed" | "mock" | "customer";
};
export type AdminQuestion = Question & { answer?: { body: string; at: number }; source: "seed" | "mock" | "customer" };

type ApiReview = { id: string; slug: string; author: string; city: string; rating: Review["rating"]; title: string; body: string; at: number; verified: boolean; helpful: number; state: ModerationState };

/* The studio's replies to seeded reviews live in the code; match them by product, author and title. */
const SEEDED = new Map(allSeededReviews().map((r) => [`${r.slug}|${r.author}|${r.title}`, r]));
const SEEDED_QUESTIONS = PRODUCTS.flatMap((p) => seededQuestions(p.slug));

const reviewsRemote = remote<ApiReview[]>([], () => all<ApiReview>("/v1/admin/reviews", "reviews"));

type ReviewLocal = { replies: Record<string, { body: string; at: number }>; featured: string[]; answers: Record<string, { body: string; at: number }> };
const reviewStore = createStore<ReviewLocal>("santalum-admin-reviews", { replies: {}, featured: [], answers: {} }, (r) => ({ replies: {}, featured: [], answers: {}, ...obj<Partial<ReviewLocal>>(r, {}) }));
/* Questions are still asked on the shop and kept in that browser (no API yet). */
const shopQuestions = createStore<{ questions: Question[] }>("santalum-reviews", { questions: [] }, (r) => ({ questions: obj<{ questions?: Question[] }>(r, {}).questions ?? [] }));

export function useReviews() {
  const list = reviewsRemote.use();
  const local = shopQuestions.use();
  const admin = reviewStore.use();
  return useMemo(() => {
    const reviews: AdminReview[] = list
      .map((r) => {
        const seed = SEEDED.get(`${r.slug}|${r.author}|${r.title}`);
        const seededReply = seed?.replies.find((x) => x.fromMaison);
        const own = admin.replies[r.id];
        return {
          id: r.id,
          slug: r.slug,
          author: r.author,
          city: r.city,
          rating: r.rating,
          title: r.title,
          body: r.body,
          at: r.at,
          verified: r.verified,
          helpful: r.helpful,
          replies: seed?.replies ?? [],
          state: r.state,
          featured: admin.featured.includes(r.id),
          reply: own ? { ...own, edited: true } : seededReply ? { body: seededReply.body, at: seededReply.at, edited: false } : undefined,
          source: seed ? ("seed" as const) : ("customer" as const),
        };
      })
      .sort((a, b) => b.at - a.at);
    const questions: AdminQuestion[] = [
      ...(local.questions ?? []).map((q) => ({ ...q, source: "customer" as const })),
      ...SEEDED_QUESTIONS.map((q) => ({ ...q, source: "seed" as const })),
    ]
      .map((q) => {
        const own = admin.answers[q.id];
        const seeded = q.answers.find((a: Reply) => a.fromMaison);
        return { ...q, answer: own ?? (seeded ? { body: seeded.body, at: seeded.at } : undefined) };
      })
      .sort((a, b) => b.at - a.at);
    return { reviews, questions };
  }, [list, local, admin]);
}

export const reviewActions = {
  async setState(ids: string[], state: ModerationState) {
    for (const id of ids) {
      const r = await api("POST", `/v1/admin/reviews/${encodeURIComponent(id)}/state`, { state });
      if (!r.ok) {
        window.alert(r.error.message);
        break;
      }
    }
    await reviewsRemote.load(true);
  },
  /** Kept in this browser until Santalum-B stores replies. */
  reply(id: string, body: string) {
    reviewStore.set((s) => ({ ...s, replies: { ...s.replies, [id]: { body, at: Date.now() } } }));
  },
  toggleFeatured(id: string) {
    reviewStore.set((s) => ({ ...s, featured: s.featured.includes(id) ? s.featured.filter((x) => x !== id) : [...s.featured, id] }));
  },
  answer(id: string, body: string) {
    reviewStore.set((s) => ({ ...s, answers: { ...s.answers, [id]: { body, at: Date.now() } } }));
  },
};

/* ---------- coupons ---------- */
type ApiCoupon = { code: string; label: string; kind: "pct" | "flat"; value: number; min: number; limit: number | null; used: number; expires: string | null; active: boolean };

const couponsRemote = remote<AdminCoupon[]>([], async () => {
  const r = await get<{ coupons: ApiCoupon[] }>("/v1/admin/coupons");
  return r && r.coupons.map((c) => ({ code: c.code, label: c.label, kind: c.kind, value: c.value, min: c.min || null, limit: c.limit, expires: c.expires ? c.expires.slice(0, 10) : null, active: c.active }));
});

export function useCoupons(): AdminCoupon[] {
  return couponsRemote.use();
}
export async function saveCoupon(c: AdminCoupon, original?: string) {
  const code = c.code.trim().toUpperCase();
  const err = await change("PUT", `/v1/admin/coupons/${encodeURIComponent(code)}`, { ...c, code, min: c.min ?? 0 });
  if (!err && original && original !== code) await change("DELETE", `/v1/admin/coupons/${encodeURIComponent(original)}`, undefined);
  await couponsRemote.load(true);
  return err;
}
/** A coupon that was used is switched off instead of deleted (the API decides). */
export function deleteCoupon(code: string) {
  return change("DELETE", `/v1/admin/coupons/${encodeURIComponent(code)}`, undefined, couponsRemote.load);
}
export function couponState(c: AdminCoupon, used: number, now: number): "active" | "off" | "expired" | "used-up" {
  if (!c.active) return "off";
  if (c.expires && new Date(c.expires + "T23:59:59").getTime() < now) return "expired";
  if (c.limit && used >= c.limit) return "used-up";
  return "active";
}

/* ---------- content (kept in this browser: no API yet) ---------- */
const contentStore = createStore<Partial<Record<Wood, ContentDraft>>>("santalum-admin-content", {}, (r) => obj(r, {}));
export function contentDefaults(wood: Wood): ContentDraft {
  return defaultContent(CONTENT[wood], featured(wood, 8).map((p) => p.slug));
}
export function useContent(wood: Wood): ContentDraft {
  const map = contentStore.use();
  return useMemo(() => map[wood] ?? contentDefaults(wood), [map, wood]);
}
export function useContentEdited(wood: Wood) {
  return !!contentStore.use()[wood];
}
export function saveContent(wood: Wood, d: ContentDraft) {
  contentStore.set((m) => ({ ...m, [wood]: d }));
}
export function resetContent(wood: Wood) {
  contentStore.set((m) => {
    const next = { ...m };
    delete next[wood];
    return next;
  });
}

/* ---------- settings ---------- */
type ApiStaffRow = { id: string; name: string; email: string; role: string; lastActiveAt: number | null };

const settingsRemote = remote<Record<string, unknown>>({}, async () => {
  const r = await get<{ settings: Record<string, unknown> }>("/v1/admin/settings");
  return r && r.settings;
});
const staffRemote = remote<Staff[]>([], async () => {
  const r = await get<{ staff: ApiStaffRow[] }>("/v1/admin/staff");
  return (
    r &&
    r.staff.map((s) => ({
      id: s.id,
      name: s.name,
      email: s.email,
      role: (s.role[0].toUpperCase() + s.role.slice(1)) as StaffRole,
      lastActive: s.lastActiveAt ? new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short" }).format(s.lastActiveAt) : "Not yet",
    }))
  );
});

function useSettingsRaw() {
  return settingsRemote.use();
}

export function useSettings(): Settings {
  const raw = settingsRemote.use();
  const staff = staffRemote.use();
  return useMemo(() => {
    const pick = <K extends Exclude<keyof Settings, "staff">>(k: K): Settings[K] => ({ ...DEFAULT_SETTINGS[k], ...obj<Partial<Settings[K]>>(raw[k], {}) }) as Settings[K];
    return { store: pick("store"), shipping: pick("shipping"), payments: pick("payments"), notifications: pick("notifications"), staff };
  }, [raw, staff]);
}

/**
 * Saves one settings group (owner only). Staff: people removed here are removed from the API;
 * new staff need a password, so they are added with the API for now (see Santalum-B README).
 */
export async function saveSettings<K extends keyof Settings>(key: K, value: Settings[K]) {
  if (key !== "staff") return change("PUT", `/v1/admin/settings/${key}`, value, settingsRemote.load);
  const next = value as Staff[];
  const removed = staffRemote.m.get().filter((s) => !next.some((n) => n.id === s.id));
  for (const s of removed) await change("DELETE", `/v1/admin/staff/${encodeURIComponent(s.id)}`, undefined);
  if (next.some((n) => !staffRemote.m.get().some((s) => s.id === n.id))) {
    window.alert("New staff accounts need a password, so they are created with the API for now. Ask the owner to add them.");
  }
  await staffRemote.load(true);
  return null;
}

/** Clears what the admin keeps in this browser (content, thresholds, review replies). Data in Santalum-B is not touched. */
export function resetAdminData() {
  for (const k of Object.keys(localStorage)) if (k.startsWith("santalum-admin-") && k !== "santalum-admin-session") localStorage.removeItem(k);
  window.location.reload();
}
