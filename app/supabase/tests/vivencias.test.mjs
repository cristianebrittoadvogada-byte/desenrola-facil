import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { handleInterest, parseInterest } from "../functions/vivencia-intake/index.ts";
import { interestAttribution } from "../web/mentoria/vivencias.mjs";

const payload = {
  request_id: randomUUID(), name: "Pessoa Fictícia", phone: "+1 202-555-0186",
  destination: "itaipava", format: "serra", availability: "fim-de-semana",
  intent: "quero-participar", source: "instagram", campaign: "destino", contact_consent: true,
};

test("mantém os campos necessários e valida consentimento, opções e sugestões", () => {
  const parsed = parseInterest({ ...payload, destination_suggestion: "deve ser ignorado", notes: "privado" });
  assert.equal(parsed.p_destination, "itaipava");
  assert.equal(parsed.p_intent, "quero-participar");
  assert.equal(parsed.p_destination_suggestion, null);
  assert.ok(!("notes" in parsed));
  assert.equal(parseInterest({ ...payload, contact_consent: false }), null);
  assert.equal(parseInterest({ ...payload, format: "desconhecido" }), null);
  assert.equal(parseInterest({ ...payload, destination: "outro", destination_suggestion: "Paraíba do Sul" }).p_destination_suggestion, "Paraíba do Sul");
  assert.equal(parseInterest({ ...payload, destination: "outro", destination_suggestion: "pessoa@email.invalid" }), null);
});

test("registra origem e campanha permitidas sem guardar consultas arbitrárias", () => {
  assert.deepEqual(interestAttribution(new URLSearchParams("utm_source=ig&utm_campaign=destino")), {source:"instagram", campaign:"destino"});
  assert.deepEqual(interestAttribution(new URLSearchParams("utm_source=whatsapp&utm_campaign=lista")), {source:"whatsapp", campaign:"lista"});
  assert.deepEqual(interestAttribution(new URLSearchParams("utm_source=constructor&utm_campaign=outro")), {source:"direto", campaign:"direto"});
});

test("aceita preflight apenas para a origem comercial e rejeita payload sem consentimento", async () => {
  const url = "https://example.invalid";
  const origin = "https://desenrola-facil-mentoria-72oq.onrender.com";
  const preflight = await handleInterest(new Request(url,{method:"OPTIONS",headers:{origin}}));
  assert.equal(preflight.status,204);
  assert.equal(preflight.headers.get("access-control-allow-origin"),origin);
  const badOrigin = await handleInterest(new Request(url,{method:"OPTIONS",headers:{origin:url}}));
  assert.equal(badOrigin.status,403);
  const denied = await handleInterest(new Request(url,{method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify({...payload,contact_consent:false})}));
  assert.equal(denied.status,400);
});

test("o formulário publica todas as opções aprovadas e tem atendimento alternativo", async () => {
  const html = await readFile(new URL("../web/mentoria/vivencias.html", import.meta.url),"utf8");
  for (const name of ["Petrópolis","Itaipava","Angra dos Reis","Mangaratiba","Rio Claro","Barra da Tijuca","Outro destino"]) assert.ok(html.includes(name));
  assert.match(html,/name="contact_consent" type="checkbox" required/);
  assert.match(html,/privacidade\.html#vivencias/);
  assert.match(html,/wa\.me\/5521967371083/);
});
