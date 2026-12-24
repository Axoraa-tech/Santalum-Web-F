import { useEffect, useMemo, useSyncExternalStore } from "react";
import { api } from "../api";
import { getUser, useUser, type Address } from "./account";
import { bag, type BagLine, type DeliveryId } from "./bag";
import { createStore } from "./store";
import type { Wood } from "./products";

/**
 * Orders, tracking and coupons, backed by the Santalum-B API.
 *
 * The signed-in customer's orders are cached in this browser and refreshed from the API when an
 * orders view mounts. Placing, cancelling, returning, tracking and checking a coupon all go to
 * the API and return promises.
 */

export type PaymentId = "upi" | "card" | "netbanking" | "cod";
export const PAYMENTS: { id: PaymentId; label: string; note: string }[] = [
  { id: "upi", label: "UPI", note: "Any UPI app" },
  { id: "card", label: "Card", note: "Credit or debit" },
  { id: "netbanking", label: "Net banking", note: "All major banks" },
  { id: "cod", label: "Pay on delivery", note: "Orders up to ₹10,000" },
];

export type OrderLine = { slug: string; name: string; wood: Wood; option?: string; optionLabel?: string; qty: number; unitPrice: number; photoId: string; note?: string };

/** Where the order is in the workshop and with the courier, as the studio records it. */
export type Fulfilment = "new" | "confirmed" | "packed" | "shipped" | "delivered" | "cancelled" | "return-requested" | "returned";

export type OrderEvent = { at: number; kind: string; text: string; by?: string };

export type Order = {
  id: string;
  userId: string;
  name: string;
  email: string;
  phone: string;
  placedAt: number;
  lines: OrderLine[];
  subtotal: number;
  shipping: number;
  total: number;
  address: Omit<Address, "id" | "isDefault">;
  delivery: DeliveryId;
  payment: PaymentId;
  giftNote?: string;
  coupon?: string;
  discount?: number;
  /** Set when the order was cancelled, or a return was asked for or completed. */
  status?: "cancelled" | "return-requested" | "returned";
  returnReason?: string;
  /** Courier and AWB once the order ships; empty strings before that. */
  courier: { name: string; awb: string };
  fulfilment: Fulfilment;
  timeline: OrderEvent[];
  paymentState: string;
  deliveredAt?: number;
  canCancel: boolean;
  canReturn: boolean;
};

/* ---------- mapping the API's order ---------- */
type ApiOrder = Omit<Order, "status" | "fulfilment" | "courier" | "address" | "timeline"> & {
  status: Fulfilment;
  courier?: { name: string; awb: string };
  address?: Omit<Address, "id" | "isDefault">;
  timeline?: OrderEvent[];
  codFee?: number;
};

function fromApi(o: ApiOrder): Order {
  const ended = o.status === "cancelled" || o.status === "return-requested" || o.status === "returned";
  return {
    ...o,
    name: o.name ?? "",
    email: o.email ?? "",
    phone: o.phone ?? "",
    userId: o.userId ?? "",
    subtotal: o.subtotal ?? 0,
    shipping: (o.shipping ?? 0) + (o.codFee ?? 0),
    address: o.address ?? { label: "", name: "", phone: "", line1: "", city: "", state: "", pin: "" },
    payment: o.payment ?? "upi",
    lines: o.lines ?? [],
    timeline: o.timeline ?? [],
    fulfilment: o.status,
    status: ended ? (o.status as Order["status"]) : undefined,
    courier: o.courier ?? { name: "", awb: "" },
    discount: o.discount || undefined,
    coupon: o.coupon || undefined,
    paymentState: o.paymentState ?? "",
    canCancel: !!o.canCancel,
    canReturn: !!o.canReturn,
  };
}

/* ---------- tracking ---------- */
export type StageKey = "placed" | "confirmed" | "packed" | "shipped" | "out" | "delivered";
export const STAGES: { key: StageKey; label: string; detail: string }[] = [
  { key: "placed", label: "Order placed", detail: "We have your order and your payment details." },
  { key: "confirmed", label: "Confirmed", detail: "The workshop has checked every piece against its batch record." },
  { key: "packed", label: "Packed", detail: "Wrapped in linen, boxed, sealed, with the records inside." },
  { key: "shipped", label: "Shipped", detail: "Handed to the courier, insured to the full value." },
  { key: "out", label: "Out for delivery", detail: "With the delivery partner in your city." },
  { key: "delivered", label: "Delivered", detail: "Signed for at the address on the order." },
];

export type Tracking = {
  current: number; // index into STAGES
  stages: { key: StageKey; label: string; detail: string; at: number; done: boolean; current: boolean }[];
  /** Calendar estimate shown to customers (working days). */
  estimate: { from: number; to: number };
  delivered: boolean;
};

const DAY = 86_400_000;
const REACHED: Record<Fulfilment, number> = { new: 0, confirmed: 1, packed: 2, shipped: 3, delivered: 5, "return-requested": 5, returned: 5, cancelled: 0 };

/** Progress from the order's recorded status. `now` is kept for callers; progress no longer depends on it. */
export function trackingFor(order: Order, now?: number): Tracking {
  void now;
  const eventAt = (kind: string) => order.timeline.find((e) => e.kind === kind)?.at ?? 0;
  let current = REACHED[order.fulfilment] ?? 0;
  if (order.fulfilment === "cancelled") {
    // the last stage it reached before it was cancelled
    current = ["packed", "confirmed"].map((k) => (eventAt(k) ? STAGES.findIndex((s) => s.key === k) : -1)).find((i) => i >= 0) ?? 0;
  }
  const at: Record<StageKey, number> = {
    placed: order.placedAt,
    confirmed: eventAt("confirmed"),
    packed: eventAt("packed"),
    shipped: eventAt("shipped"),
    out: 0,
    delivered: order.deliveredAt ?? eventAt("delivered"),
  };
  if (current >= 5) at.out = at.delivered;
  const days = order.delivery === "express" ? [1, 2] : [3, 5];
  return {
    current,
    stages: STAGES.map((s, i) => ({ key: s.key, label: s.label, detail: s.detail, at: at[s.key], done: i <= current, current: i === current })),
    estimate: { from: order.placedAt + days[0] * DAY, to: order.placedAt + days[1] * DAY },
    delivered: current === STAGES.length - 1,
  };
}

/** A clock that ticks on the client so time-based labels update without a reload. `null` until hydrated. */
export function useNow(intervalMs = 15_000): number | null {
  return useSyncExternalStore(
    (cb) => {
      const t = window.setInterval(cb, intervalMs);
      return () => window.clearInterval(t);
    },
    () => Math.floor(Date.now() / intervalMs) * intervalMs,
    () => null,
  );
}

/* ---------- the customer's orders ---------- */
const orders = createStore<Order[]>("santalum-my-orders", [], (r) => (Array.isArray(r) ? (r as Order[]) : []));

let lastLoad = 0;
async function loadOrders(force = false) {
  if (!force && Date.now() - lastLoad < 10_000) return;
  lastLoad = Date.now();
  const r = await api<{ orders: ApiOrder[] }>("GET", "/v1/me/orders");
  if (r.ok) orders.set(r.data.orders.map(fromApi));
  else if (r.error.status === 401) orders.set([]);
}

function upsert(o: Order) {
  orders.set((all) => [o, ...all.filter((x) => x.id !== o.id)]);
}

/** The signed-in customer's orders, newest first. */
export function useOrders(): Order[] {
  const user = useUser();
  const all = orders.use();
  useEffect(() => {
    if (user) void loadOrders();
  }, [user]);
  return useMemo(() => (user ? all.filter((o) => o.userId === user.id) : []), [user, all]);
}

/** Look up one order of the signed-in customer. */
export function useOrder(id: string | null | undefined): Order | undefined {
  const mine = useOrders();
  return id ? mine.find((o) => o.id === id.trim().toUpperCase()) : undefined;
}

/* ---------- placing an order ---------- */
export type PlaceOrderInput = {
  lines: BagLine[];
  address: Omit<Address, "id" | "isDefault">;
  delivery: DeliveryId;
  payment: PaymentId;
  giftNote?: string;
  coupon?: string;
};

export type PlaceResult = { ok: true; order: Order } | { ok: false; error: string };

/**
 * Requires a signed-in customer. The API checks stock, prices and the coupon, saves the order and
 * returns it; the bag is emptied only when the order is saved.
 * Online payments are recorded as pending until Razorpay is connected.
 */
export async function placeOrder(input: PlaceOrderInput): Promise<PlaceResult> {
  if (!getUser()) return { ok: false, error: "Please sign in to place your order." };
  if (!input.lines.length) return { ok: false, error: "Your bag is empty." };
  const a = input.address;
  const r = await api<{ order: ApiOrder }>("POST", "/v1/orders", {
    lines: input.lines.map(({ slug, option, qty, note }) => ({ slug, option: option ?? "", qty, note: note ?? "" })),
    address: { label: a.label, name: a.name, phone: a.phone, line1: a.line1, line2: a.line2 ?? "", city: a.city, state: a.state, pin: a.pin },
    delivery: input.delivery,
    payment: input.payment,
    giftNote: input.giftNote ?? "",
    coupon: input.coupon ?? "",
  });
  if (!r.ok) return { ok: false, error: r.error.status === 401 ? "Please sign in to place your order." : r.error.message };
  const order = fromApi(r.data.order);
  upsert(order);
  bag.clear();
  return { ok: true, order };
}

/* ---------- public tracking ---------- */

/** Shown on every track page as "Try the example". */
export const EXAMPLE = { id: "SM-2611-0412", email: "guest@example.com", phone: "9876543210" };

/**
 * Public tracking: order number plus the email or phone on the order. The example order always
 * resolves, so the tracker can be tried without buying anything. A tracked order carries no
 * personal details (name, email, address are empty).
 */
export async function findOrder(id: string, emailOrPhone: string): Promise<Order | undefined> {
  const key = id.trim().toUpperCase();
  const contact = emailOrPhone.trim().toLowerCase().replace(/\s/g, "");
  if (!key || !contact) return undefined;
  if (key === EXAMPLE.id && (contact === EXAMPLE.email || contact === EXAMPLE.phone)) return exampleOrder();
  const mine = orders.get().find((o) => o.id === key && (o.email === contact || o.phone.endsWith(contact.replace(/\D/g, "").slice(-10))));
  const r = await api<{ order: ApiOrder }>("GET", `/v1/track?id=${encodeURIComponent(key)}&contact=${encodeURIComponent(contact)}`);
  if (!r.ok) return undefined;
  const found = fromApi(r.data.order);
  return mine ? { ...mine, ...found, name: mine.name, email: mine.email, phone: mine.phone, address: mine.address, userId: mine.userId } : found;
}

function exampleOrder(): Order {
  const placedAt = Date.now() - 2 * DAY;
  return {
    id: EXAMPLE.id,
    userId: "example",
    name: "A. Guest",
    email: EXAMPLE.email,
    phone: EXAMPLE.phone,
    placedAt,
    lines: [
      { slug: "r-japa-mala-108", name: "Japa Mala, 108 beads", wood: "red", option: "8-mm", optionLabel: "8 mm", qty: 1, unitPrice: 5600, photoId: "photo-1742219335029-951834824ed2" },
      { slug: "w-chandan-attar", name: "Chandan Attar", wood: "white", option: "6-ml", optionLabel: "6 ml", qty: 1, unitPrice: 4200, photoId: "photo-1695049999693-bf4f95cfae6e" },
    ],
    subtotal: 9800,
    shipping: 0,
    total: 9800,
    address: { label: "Home", name: "A. Guest", phone: EXAMPLE.phone, line1: "12, 4th Cross, Jayalakshmipuram", city: "Mysuru", state: "Karnataka", pin: "570012" },
    delivery: "standard",
    payment: "upi",
    courier: { name: "Delhivery", awb: "48120039175" },
    fulfilment: "shipped",
    timeline: [
      { at: placedAt, kind: "placed", text: "Order placed" },
      { at: placedAt + 3 * 3_600_000, kind: "confirmed", text: "Confirmed" },
      { at: placedAt + 20 * 3_600_000, kind: "packed", text: "Packed" },
      { at: placedAt + 30 * 3_600_000, kind: "shipped", text: "Shipped (Delhivery, AWB 48120039175)" },
    ],
    paymentState: "paid",
    canCancel: false,
    canReturn: false,
  };
}

export function formatDate(ms: number, withTime = false) {
  return new Intl.DateTimeFormat("en-IN", withTime ? { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" } : { weekday: "short", day: "numeric", month: "short" }).format(ms);
}

/* ---------- coupons ---------- */
export type CouponResult = { ok: true; code: string; label: string; discount: number } | { ok: false; error: string };
type CouponRule = { code: string; label: string; kind: "pct" | "flat"; value: number; min: number };

const coupons = new Map<string, CouponRule | string>(); // rule, or the API's error message

/** Checks a code with the API and remembers its rule. Use it when the customer presses Apply. */
export async function checkCoupon(code: string, subtotal: number): Promise<CouponResult> {
  const key = code.trim().toUpperCase();
  if (!key) return { ok: false, error: "Enter a code." };
  const r = await api<CouponRule & { discount: number }>("POST", "/v1/coupons/check", { code: key, subtotal });
  if (r.ok) {
    coupons.set(key, { code: r.data.code, label: r.data.label, kind: r.data.kind, value: r.data.value, min: r.data.min });
    return { ok: true, code: r.data.code, label: r.data.label, discount: r.data.discount };
  }
  // A code that only failed on the bag's size may become valid as the bag grows: keep asking.
  if (r.error.code !== "offline" && !/needs a bag/.test(r.error.message)) coupons.set(key, r.error.message);
  return { ok: false, error: r.error.message };
}

/**
 * The discount for a code already checked with checkCoupon, recomputed for the current subtotal.
 * Safe to call while rendering. The API checks the code again when the order is placed.
 */
export function applyCoupon(code: string, subtotal: number): CouponResult {
  const key = code.trim().toUpperCase();
  const c = coupons.get(key);
  if (!c) return { ok: false, error: "Press Apply to check this code." };
  if (typeof c === "string") return { ok: false, error: c };
  if (subtotal < c.min) return { ok: false, error: `This code needs a bag of ₹${c.min.toLocaleString("en-IN")} or more.` };
  const discount = Math.min(c.kind === "pct" ? Math.round((subtotal * c.value) / 100) : c.value, subtotal);
  return { ok: true, code: c.code, label: c.label, discount };
}

/* ---------- after the order ---------- */
async function transition(id: string, path: "cancel" | "return", body: unknown): Promise<string | null> {
  const r = await api<{ order: ApiOrder }>("POST", `/v1/me/orders/${encodeURIComponent(id)}/${path}`, body);
  if (!r.ok) return r.error.message;
  upsert(fromApi(r.data.order));
  return null;
}

/** Allowed until the order ships. Resolves to an error message or null. */
export function cancelOrder(id: string, now?: number, reason = ""): Promise<string | null> {
  void now;
  return transition(id, "cancel", { reason });
}

/** Allowed within 14 days of delivery. Resolves to an error message or null. */
export function requestReturn(id: string, reason: string, now?: number): Promise<string | null> {
  void now;
  if (!reason.trim()) return Promise.resolve("Tell us briefly why, so we can help.");
  return transition(id, "return", { reason: reason.trim() });
}

/** True when the customer can still cancel. */
export function canCancel(o: Order, now?: number) {
  void now;
  return o.canCancel;
}
export function canReturn(o: Order, now?: number) {
  void now;
  return o.canReturn;
}

/** Reload the customer's orders from the API (after sign-in, or on an orders page). */
export const refreshOrders = () => loadOrders(true);
