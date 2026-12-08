const origin = "https://desenrola-facil-mentoria-72oq.onrender.com";
const choices = {
  destination: ["petropolis", "itaipava", "angra", "mangaratiba", "rio-claro", "barra", "outro", "flexivel"],
  format: ["um-dia", "serra", "mar", "intimista", "tres-dias", "flexivel"],
  availability: ["sabado", "domingo", "fim-de-semana", "dia-util", "flexivel"],
  intent: ["quero-participar", "depende-investimento", "acompanhar"],
  source: ["instagram", "whatsapp", "site", "indicacao", "direto"],
  campaign: ["destino", "fora-do-automatico", "formatos", "proximo-destino", "lista", "direto"],
};

const buckets = new Map<string, { count: number; until: number }>();

function allow(address: string) {
  const now = Date.now();
  if (buckets.size >= 2000) {
    for (const [key, value] of buckets) if (value.until <= now) buckets.delete(key);
  }
  const bucket = buckets.get(address);
  if (bucket && bucket.until > now) return ++bucket.count <= 8;
  if (buckets.size >= 2000) return false;
  buckets.set(address, { count: 1, until: now + 900000 });
  return true;
}

export function parseInterest(payload: Record<string, unknown>) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.company_website) return null;
  const text = (field: string) => typeof payload[field] === "string" ? (payload[field] as string).trim() : "";
  const requestId = text("request_id");
  const name = text("name");
  const phone = text("phone");
  const digits = phone.replace(/\D/g, "");
  const suggestion = text("destination_suggestion");
  if (payload.contact_consent !== true ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) ||
    name.length < 2 || name.length > 160 || /[\u0000-\u001f\u007f]/.test(name) ||
    digits.length < 10 || digits.length > 15 || !/^\+?[0-9 ().-]+$/.test(phone)) return null;
  for (const [field, allowed] of Object.entries(choices)) if (!allowed.includes(text(field))) return null;
  if (text("destination") === "outro" && !/^[\p{L}\p{M} .’'-]{2,70}$/u.test(suggestion)) return null;
  return {
    p_request_id: requestId, p_name: name, p_phone: phone, p_consent: true,
    p_destination: text("destination"), p_destination_suggestion: text("destination") === "outro" ? suggestion : null,
    p_format: text("format"), p_availability: text("availability"), p_intent: text("intent"),
    p_source: text("source"), p_campaign: text("campaign"),
  };
}

export async function handleInterest(request: Request) {
  const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store", vary: "Origin" });
  const reply = (status: number, body: object | null = null) =>
    new Response(body ? JSON.stringify(body) : null, { status, headers });
  if (request.headers.get("origin") !== origin) return reply(403, { error: "origin_not_allowed" });
  headers.set("access-control-allow-origin", origin);
  headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
  headers.set("access-control-allow-headers", "apikey, content-type");
  if (request.method === "OPTIONS") return reply(204);
  if (request.method === "GET") {
    const configured = Deno.env.get("SUPABASE_URL") && Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    return configured ? reply(204) : reply(503, { error: "intake_unavailable" });
  }
  if (request.method !== "POST") return reply(405, { error: "method_not_allowed" });
  const address = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || "unknown";
  const addressHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address));
  const rateKey = Array.from(new Uint8Array(addressHash), byte => byte.toString(16).padStart(2, "0")).join("");
  if (!allow(rateKey)) return reply(429, { error: "rate_limited" });
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return reply(415, { error: "json_required" });
  if (Number(request.headers.get("content-length")) > 4096) return reply(413, { error: "request_too_large" });
  let body;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).length > 4096) return reply(413, { error: "request_too_large" });
    body = parseInterest(JSON.parse(raw));
  } catch {
    return reply(400, { error: "invalid_json" });
  }
  if (!body) return reply(400, { error: "invalid_interest" });
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) return reply(503, { error: "intake_unavailable" });
  try {
    const result = await fetch(`${url}/rest/v1/rpc/capture_vivencia_interest`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: key, authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(7000),
    });
    if (result.ok && (await result.json()).accepted === true) return reply(200, { accepted: true });
  } catch {
    // Keep upstream errors and customer details out of public responses.
  }
  return reply(503, { error: "intake_unavailable" });
}

if (typeof Deno !== "undefined") Deno.serve(handleInterest);
