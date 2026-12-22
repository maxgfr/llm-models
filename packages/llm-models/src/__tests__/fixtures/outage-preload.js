// Preloaded into a spawned CLI: every service answers 503, except the hosts named in LLM_MODELS_UP,
// which answer with the JSON document of that variable (`{ "models.dev": {…} }`).
const up = JSON.parse(process.env.LLM_MODELS_UP ?? "{}");

globalThis.fetch = async (input) => {
  const host = new URL(String(input)).host;
  return host in up
    ? new Response(JSON.stringify(up[host]))
    : new Response("down", { status: 503, statusText: "Down" });
};
