import { BUSINESS_WHATSAPP_NUMBER } from "./lead-whatsapp.mjs";

const campaigns = ["destino", "fora-do-automatico", "formatos", "proximo-destino", "lista"];
const sources = { ig: "instagram", instagram: "instagram", whatsapp: "whatsapp", site: "site", indicacao: "indicacao" };

export function interestAttribution(params) {
  const rawSource = params.get("utm_source")?.toLowerCase();
  const campaign = params.get("utm_campaign");
  return {
    source: Object.hasOwn(sources, rawSource) ? sources[rawSource] : "direto",
    campaign: campaigns.includes(campaign) ? campaign : "direto",
  };
}

if (typeof document !== "undefined") {
  const form = document.getElementById("vivencia-form");
  const status = document.getElementById("v-status");
  const whatsapp = document.getElementById("v-whatsapp");
  const submit = form.querySelector('button[type="submit"]');
  const destination = form.elements.destination;
  const suggestion = form.elements.destination_suggestion;
  const contact = document.getElementById("v-contato");
  const config = window.DESENROLA_SUPABASE_CONFIG;
  const endpoint = config?.url ? `${config.url}/functions/v1/vivencia-intake` : null;
  const params = new URLSearchParams(location.search);
  const attribution = interestAttribution(params);
  const initialWhatsAppHref = whatsapp.href;
  let requestId;
  let submitted = false;
  let submitting = false;
  let crmAvailable = false;

  function toggleSuggestion() {
    const isOther = destination.value === "outro";
    document.getElementById("v-outro").hidden = !isOther;
    suggestion.required = isOther;
    suggestion.disabled = !isOther;
  }

  const format = params.get("formato");
  if (format && Array.from(form.elements.format.options).some(option => option.value === format)) {
    form.elements.format.value = format;
  }
  toggleSuggestion();

  async function checkIntake() {
    try {
      if (endpoint && config.key) {
        const response = await fetch(endpoint, { headers: { apikey: config.key }, signal: AbortSignal.timeout(2200) });
        crmAvailable = response.status === 204;
      }
    } catch {
      // WhatsApp remains available when the CRM cannot be reached.
    }
    contact.hidden = !crmAvailable;
    for (const field of contact.querySelectorAll("input")) field.disabled = !crmAvailable;
    submit.textContent = crmAvailable ? "Entrar na lista" : "Preparar mensagem para o WhatsApp";
    submit.disabled = false;
  }

  function prepareWhatsApp() {
    const option = field => form.elements[field].selectedOptions[0].text;
    const where = destination.value === "outro" ? suggestion.value.trim() : option("destination");
    const message = `Olá! Quero receber informações sobre as Vivências Desenrola Fácil.\nDestino: ${where}\nFormato: ${option("format")}\nDisponibilidade: ${option("availability")}\nInteresse: ${option("intent")}\nOrigem: ${attribution.source} / ${attribution.campaign}\nAutorizo retorno sobre este pedido.`;
    whatsapp.href = `https://wa.me/${BUSINESS_WHATSAPP_NUMBER}?text=${encodeURIComponent(message)}`;
    whatsapp.textContent = "Revisar e enviar pelo WhatsApp";
  }

  checkIntake();

  form.addEventListener("input", () => {
    toggleSuggestion();
    requestId = undefined;
    submitted = false;
    whatsapp.href = initialWhatsAppHref;
    whatsapp.textContent = "Prefiro conversar pelo WhatsApp";
    status.textContent = "";
  });

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submitting || submitted || !form.reportValidity()) return;
    if (destination.value === "outro" && !/^[\p{L}\p{M} .’'-]{2,70}$/u.test(suggestion.value.trim())) {
      status.textContent = "Informe apenas o nome da cidade ou região.";
      suggestion.focus();
      return;
    }
    if (!crmAvailable) {
      prepareWhatsApp();
      status.textContent = "Suas escolhas estão prontas. Abra o WhatsApp, revise e envie a mensagem para entrar na lista.";
      whatsapp.focus();
      return;
    }
    const phone = form.elements.phone.value.trim();
    const digitCount = phone.replace(/\D/g, "").length;
    if (digitCount < 10 || digitCount > 15 || !/^\+?[0-9 ().-]+$/.test(phone)) {
      status.textContent = "Confira seu WhatsApp com DDD.";
      form.elements.phone.focus();
      return;
    }
    requestId ??= crypto.randomUUID();
    const data = {
      ...Object.fromEntries(new FormData(form)),
      ...attribution,
      request_id: requestId,
      contact_consent: form.elements.contact_consent.checked,
    };
    submitting = true;
    const fields = Array.from(form.elements).filter(field => !field.disabled);
    for (const field of fields) field.disabled = true;
    status.textContent = "Registrando seu interesse…";
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", apikey: config.key },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify(data),
      });
      if (!response.ok || (await response.json()).accepted !== true) throw new Error("intake_unavailable");
      submitted = true;
      status.textContent = "Seu interesse foi registrado. A equipe poderá falar com você sobre seu pedido. Nenhuma vaga foi reservada.";
    } catch {
      prepareWhatsApp();
      status.textContent = "O formulário não confirmou o registro. Tente novamente ou revise e envie suas escolhas pelo WhatsApp.";
    } finally {
      submitting = false;
      for (const field of fields) field.disabled = false;
      submit.disabled = submitted;
      status.focus();
    }
  });
}
