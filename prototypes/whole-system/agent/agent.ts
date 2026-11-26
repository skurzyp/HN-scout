// PROTOTYPE, throwaway. Root agent: the `agent` Model slot. In the real app the model value comes
// from the provider layer (eve's openai() helper by default); any AI SDK LanguageModel works.
import { defineAgent } from "eve";
import { openai } from "eve/models/openai";

export default defineAgent({
  model: openai("gpt-6-luna"),
  reasoning: "low",
});
