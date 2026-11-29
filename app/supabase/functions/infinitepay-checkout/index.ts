import { createClient } from "@supabase/supabase-js";

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const apiKey = Deno.env.get("INFINITEPAY_API_KEY") ?? "";
const handle = (Deno.env.get("INFINITEPAY_HANDLE") ?? "").replace(/^\$/, "").trim();
const siteUrl = Deno.env.get("INFINITEPAY_SUCCESS_URL") ?? "https://desenrola-facil-mentoria-72oq.onrender.com/";
const functionBase = `${supabaseUrl.replace(/\/$/, "")}/functions/v1`;
const webhookUrl = `${functionBase}/infinitepay-webhook`;
const noticeVersion = "2026-11-29-v1";
const allowedOrigins = new Set([
  ...(Deno.env.get("WEB_ORIGIN") ?? "").split(",").map((value) => value.trim()).filter(Boolean),
  "https://desenrola-facil-mentoria-72oq.onrender.com",
  "https://desenrola-facil-painel-72oq.onrender.com",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
]);
const database = supabaseUrl && serviceRoleKey
  ? createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } })
  : null;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function reply(body: unknown, status = 200, origin = "") {
  const headers = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store", vary: "Origin" });
  if (origin && allowedOrigins.has(origin)) {
    headers.set("access-control-allow-origin", origin);
    headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
    headers.set("access-control-allow-headers", "apikey, content-type, x-client-info");
    headers.set("access-control-max-age", "600");
  }
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
}

async function sha256Hex(value: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normalizePhone(value: unknown) {
  if (typeof value !== "string" || value.length > 40) return "";
  const digits = value.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return "";
  if (value.trim().startsWith("+")) return `+${digits}`;
  return digits.startsWith("55") && (digits.length === 12 || digits.length === 13) ? `+${digits}` : `+55${digits}`;
}

function isTrustedCheckoutUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" &&
      (parsed.hostname === "infinitepay.io" || parsed.hostname.endsWith(".infinitepay.io"));
  } catch { return false; }
}

function clientAddress(request: Request) {
  return request.headers.get("cf-connecting-ip")?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || "unknown";
}

async function readJson(request: Request) {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > 8192) throw new Error("request_too_large");
  const value = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_json");
  return value as Record<string, unknown>;
}

async function statusForOrder(orderNsu: string, origin: string) {
  if (!database || !uuidPattern.test(orderNsu)) return reply({ error: "invalid_order" }, 422, origin);
  const { data, error } = await database.from("payment_sessions")
    .select("status,expires_at")
    .eq("provider", "infinitepay").eq("checkout_request_id", orderNsu).maybeSingle();
  if (error) return reply({ error: "payment_status_unavailable" }, 503, origin);
  if (!data) return reply({ error: "order_not_found" }, 404, origin);
  return reply({ status: data.status, expires_at: data.expires_at }, 200, origin);
}

Deno.serve(async (request) => {
  const origin = request.headers.get("origin") ?? "";
  if (request.method === "OPTIONS") return reply({}, 204, origin);
  if (origin && !allowedOrigins.has(origin)) return reply({ error: "origin_not_allowed" }, 403);
  if (request.method === "GET") {
    const url = new URL(request.url);
    if (url.searchParams.get("health") === "1") {
      return reply({ available: Boolean(database && apiKey && handle) }, 200, origin);
    }
    return await statusForOrder(url.searchParams.get("order_nsu") ?? "", origin);
  }
  if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, origin);
  if (!database) return reply({ error: "checkout_database_not_configured" }, 503, origin);
  if (!apiKey || !handle) return reply({ error: "infinitepay_not_configured" }, 503, origin);
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return reply({ error: "json_required" }, 415, origin);
  }

  let input: Record<string, unknown>;
  try { input = await readJson(request); }
  catch (error) { return reply({ error: error instanceof Error ? error.message : "invalid_json" }, 400, origin); }
  if (typeof input.company_website === "string" && input.company_website.trim()) {
    return reply({ accepted: true }, 202, origin);
  }
  if (input.notice_accepted !== true || input.notice_version !== noticeVersion) {
    return reply({ error: "privacy_notice_required" }, 403, origin);
  }
  const requestId = typeof input.request_id === "string" ? input.request_id : "";
  const fullName = typeof input.full_name === "string" ? input.full_name.trim() : "";
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  const phone = normalizePhone(input.phone);
  if (!uuidPattern.test(requestId)) return reply({ error: "invalid_request_id" }, 422, origin);
  if (fullName.length < 2 || fullName.length > 160) return reply({ error: "invalid_name" }, 422, origin);
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply({ error: "invalid_email" }, 422, origin);
  if (!phone) return reply({ error: "invalid_phone" }, 422, origin);

  const requestHash = await sha256Hex(JSON.stringify({ requestId, fullName, email, phone, noticeVersion }));
  const ipHash = await sha256Hex(clientAddress(request));
  const created = await database.rpc("create_infinitepay_public_sale", {
    p_request_id: requestId,
    p_request_hash: requestHash,
    p_ip_hash: ipHash,
    p_full_name: fullName,
    p_email: email,
    p_phone: phone,
    p_notice_version: noticeVersion,
  });
  const row = Array.isArray(created.data) ? created.data[0] : created.data;
  if (created.error || !row) {
    const message = String(created.error?.message ?? "");
    if (message.includes("rate limited")) return reply({ error: "rate_limited" }, 429, origin);
    if (message.includes("request id conflict")) return reply({ error: "request_id_conflict" }, 409, origin);
    if (message.includes("Invalid phone")) return reply({ error: "invalid_phone" }, 422, origin);
    if (message.includes("Invalid checkout")) return reply({ error: "invalid_checkout_details" }, 422, origin);
    return reply({ error: "checkout_order_not_created" }, 503, origin);
  }
  if (row.reused && row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
    return reply({ error: "checkout_expired_start_again" }, 409, origin);
  }
  const { data: existingSession, error: sessionReadError } = await database.from("payment_sessions")
    .select("id,checkout_url,status,expires_at")
    .eq("id", row.session_id).single();
  if (sessionReadError || !existingSession) return reply({ error: "checkout_session_unavailable" }, 503, origin);
  if (existingSession.status === "confirmed") return reply({ error: "already_paid" }, 409, origin);
  if (existingSession.checkout_url && isTrustedCheckoutUrl(existingSession.checkout_url)) {
    return reply({ checkout_url: existingSession.checkout_url, order_nsu: requestId, reused: true }, 200, origin);
  }

  const validUntil = existingSession.expires_at ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const success = new URL(siteUrl);
  success.searchParams.set("checkout", "return");
  success.searchParams.set("order_nsu", requestId);
  const payload = {
    handle,
    items: [{ quantity: 1, price: Math.round(Number(row.amount) * 100), description: String(row.product_name) }],
    order_nsu: requestId,
    redirect_url: success.toString(),
    webhook: { url: webhookUrl, events: ["paid", "settled"] },
    customer: { name: fullName, email, phone_number: phone },
    options: {
      single_payment: true,
      payment_methods_enabled: ["credit_card", "pix"],
      assured_installments: 0,
      valid_until: validUntil,
    },
  };

  let providerResponse: Response;
  try {
    providerResponse = await fetch("https://api.checkout.infinitepay.io/links", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    return reply({ error: "checkout_provider_result_uncertain" }, 502, origin);
  }
  const providerData = await providerResponse.json().catch(() => ({})) as Record<string, unknown>;
  if (!providerResponse.ok) {
    return reply({ error: providerResponse.status === 403 ? "infinitepay_account_mismatch" : "checkout_provider_rejected" }, 502, origin);
  }
  const checkoutUrl = providerData.url ?? providerData.checkout_url ?? providerData.payment_url;
  if (!isTrustedCheckoutUrl(checkoutUrl)) return reply({ error: "checkout_provider_result_uncertain" }, 502, origin);

  const { error: updateError } = await database.from("payment_sessions").update({
    checkout_url: checkoutUrl,
    external_charge_id: requestId,
    status: "pending",
    expires_at: validUntil,
  }).eq("id", existingSession.id).eq("provider", "infinitepay");
  if (updateError) return reply({ error: "checkout_result_uncertain" }, 503, origin);
  return reply({ checkout_url: checkoutUrl, order_nsu: requestId, reused: false }, 201, origin);
});
