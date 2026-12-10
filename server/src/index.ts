import "dotenv/config";
import { createApp } from "./app.js";
import { labelOf, resolveAppProviders } from "./lib/ai.js";

const port = Number(process.env.PORT ?? 4000);
// Listen on all interfaces so a phone on the same Wi-Fi can reach the API.
createApp().listen(port, "0.0.0.0", () => {
  console.log(`API listening on http://localhost:${port}`);
  void resolveAppProviders().then((providers) =>
    console.log(
      providers.length
        ? `AI features: built-in coach via ${providers.map(labelOf).join(", then ")}`
        : "AI features: no built-in coach (install Ollama, or set GROQ_API_KEY / GEMINI_API_KEY / ANTHROPIC_API_KEY). People can still link their own AI account in the app.",
    ),
  );
});
