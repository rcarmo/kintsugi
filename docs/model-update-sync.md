# Model update sync

A **model update sync** is an explicit review of Kintsugi's popular-model recommendations and a reset of its known-model baseline. It is not an automatic provider catalogue refresh.

## Before changing code

Describe, per popular provider:

1. **What is popular right now:** the ordered curated recommendations in `packages/llm/src/server/hardcoded-provider-knowledge.ts`, plus any available models automatically promoted because their IDs are absent from `packages/llm/src/server/shipped-provider-models.ts`.
2. **What we want to be popular:** the proposed ordered recommendations, showing additions, removals, and reordering. Explain the intended roles and tradeoffs using current catalogue information; distinguish catalogue facts from model-quality judgments.

Keep the legacy `openai-codex` recommendations aligned with OpenAI where its catalogue supports the same IDs. Cover the other popular providers, currently Anthropic, GitHub Copilot, and xAI, rather than silently resetting their baseline without reviewing their recommendations.

## Make the sync

Update these together:

- **Curated recommendations:** edit `hardcodedPopularModels` in `hardcoded-provider-knowledge.ts` to reflect the agreed order.
- **Known-model baseline:** replace the per-provider ID lists in `shipped-provider-models.ts` with all models currently known for those providers, not just recommended models or models available to one authenticated account. Use the current official Pi catalogues, including refreshed official catalogue data when available. Keep IDs unique and sorted; record the catalogue version/source in the file comment. Do not include user-defined custom models in this baseline.

Resetting the baseline makes today's models known. An automatically promoted model that should remain popular after the sync must therefore be included in the curated recommendations. Future IDs not in the new baseline will qualify for automatic promotion again.

Do **not** regenerate the baseline during startup or automatic catalogue refreshes: that would erase the distinction between known and newly discovered models.

## Selection rules to preserve

- Only models available to the connection can become setup defaults.
- Curated recommendations come first, in explicit order.
- IDs absent from the baseline for a popular provider come next, sorted by model ID.
- The combined default list has at most **five models per provider**. If more new models qualify, ID order determines which fit; it does not claim to rank their quality or recency.
- Known non-curated models are not automatically promoted. If no recommendations are available, the existing highest-known-input-price rule chooses one model.
- Providers without a baseline keep their existing price-based default behavior.
- Do not overwrite saved model selections or an active model. Default seeding still happens only when the user has no selections for that provider.

## Verify and report

Update the non-UI tests in `packages/llm/test/server/default-provider-models.test.ts` for the agreed curated order. Keep coverage for new-ID promotion, the five-model cap, deterministic ordering, unavailable models, and known non-curated models. Test through the recommendation functions, not UI markup.

Run:

```sh
bun test packages/llm/test/server/default-provider-models.test.ts packages/agent/test/server/model-preferences.test.ts
bun run check
```

Report the final ordered recommendations and confirm that the known-model baseline was refreshed in the same change.

## Bundled catalogue changes in Pi AI 1.9.1

Compared with 1.8.0, the bundled chat catalogue adds 77 provider/model IDs and
removes 40. The removed GitHub Copilot IDs are `claude-fable-5`,
`gemini-3.8-flash`, `gemini-4-argon`, `grok-4.6`, and `kimi-k3`. A live provider
catalogue may still offer an ID absent from the bundled list. Saved selections
are unchanged; choose an available model if yours no longer resolves.

## Removed in Pi AI 1.8.0

The bundled Pi AI 1.8.0 catalogue dropped 77 provider/model IDs compared with
1.7.0. This list describes the bundled catalogue, not what a live provider or a
custom catalogue may still offer. Saved selections are not remapped. If an
Agent's model is unavailable, choose an available model below its prompt and
resend the draft. You do not need to recreate the Agent. For example,
`anthropic/claude-sonnet-4-6` remains in the catalogue if your connection offers it.

<details>
<summary>Removed bundled provider/model IDs</summary>

```text
anthropic/claude-sonnet-4-5
anthropic/claude-sonnet-4-5-20250929
baseten/deepseek-ai/DeepSeek-V4-Flash-0731
baseten/deepseek-ai/DeepSeek-V4.1-Flash
baseten/deepseek-ai/DeepSeek-V4.1-Flash-Fast
baseten/nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B
baseten/openai/gpt-oss-120b
baseten/zai-org/GLM-5.2-Fast
google-vertex/gemini-2.5-flash
google-vertex/gemini-2.5-flash-lite
google-vertex/gemini-2.5-pro
huggingface/deepseek-ai/DeepSeek-R1
huggingface/deepseek-ai/DeepSeek-V3-0324
huggingface/inclusionAI/Ling-3.0-flash-Fin
huggingface/inclusionAI/Ling-3.1-flash
huggingface/meta-llama/Llama-3.2-1B-Instruct
huggingface/MiniMaxAI/MiniMax-M2
huggingface/MiniMaxAI/MiniMax-M2.1
huggingface/moonshotai/Kimi-K2-Instruct
huggingface/moonshotai/Kimi-K2-Instruct-0905
huggingface/moonshotai/Kimi-K2-Thinking
huggingface/NousResearch/Hermes-3-Llama-3.1-70B
huggingface/nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4
huggingface/Qwen/Qwen3-235B-A22B-Thinking-2507
huggingface/Qwen/Qwen3-8B
huggingface/Qwen/Qwen3.5-122B-A10B
huggingface/Qwen/Qwen3.8-Flash-Next-FP8
huggingface/stepfun-ai/Step-3.5-Flash
huggingface/stepfun-ai/Step-3.7-Flash
huggingface/tencent/Hy3
huggingface/tencent/Hy4-preview
huggingface/XiaomiMiMo/MiMo-V2.5
huggingface/XiaomiMiMo/MiMo-V2.5-Pro
huggingface/zai-org/GLM-4.5
huggingface/zai-org/GLM-4.5-Air
huggingface/zai-org/GLM-4.5V
huggingface/zai-org/GLM-4.6V
huggingface/zai-org/GLM-4.6V-Flash
huggingface/zai-org/GLM-5.1
mistral/glm-5-2
mistral/zai-glm-5-2
nvidia/google/gemma-3-12b-it
nvidia/google/gemma-3-4b-it
nvidia/nvidia/cosmos-reason2-8b
opencode/beam-free
opencode/kimi-k2.7-code
opencode-go/beam-free
opencode-go/hungerg-free
opencode-go/hy4-flash-free
opencode-go/kimi-k2.7-code
opencode-go/step-5-preview
openrouter/anthropic/claude-sonnet-4.5:batch
openrouter/google/gemini-2.5-flash
openrouter/google/gemini-2.5-pro
openrouter/inclusionai/ling-3.0-tiny
openrouter/inclusionai/ling-3.2-flash
openrouter/moonshotai/kimi-k2
openrouter/moonshotai/kimi-k2-0905
openrouter/nex-agi/nex-n2.5-pro
openrouter/nex-agi/nex-n2.6
openrouter/openai/gpt-4-turbo:batch
openrouter/openai/gpt-4.1-nano:batch
openrouter/openai/o3-mini:batch
openrouter/openai/o4-mini:batch
openrouter/qwen/qwen3-235b-a22b-thinking-2507
openrouter/recursive/flint-v1.0:free
openrouter/stepfun/step-5-preview
openrouter/upstage/solar-mini4
openrouter/z-ai/glm-5.2:batch
radius/claude-sonnet-4-5
together/Prism-ML/Ternary-Bonsai-27B
vercel-ai-gateway/google/gemini-2.5-flash-batch
vercel-ai-gateway/google/gemini-2.5-pro-batch
vercel-ai-gateway/recursive/flint-v1.0
vercel-ai-gateway/reflection/beam-free
zai-coding-cn/glm-4.6v
zai-coding-cn/glm-5.3-highspeed
```

</details>

## Bundled catalogue changes in Pi AI 1.10.0

The offline bundled chat catalogue adds 9 provider/model IDs and removes 19
(1,703 → 1,693). It adds GPT-6.3 Astra on six providers, including OpenAI
and Codex. The OpenAI and Codex entries do not support thinking `off`.
The removed IDs are all on OpenRouter and Vercel AI Gateway. Kintsugi does not
rewrite saved selections; a connected provider may still list an ID that is
absent from the bundle.

<details>
<summary>Removed bundled IDs</summary>

```text
openrouter/openai/gpt-5-mini:batch
openrouter/openai/gpt-5-nano:batch
openrouter/openai/gpt-5-pro
openrouter/openai/gpt-5-pro:batch
openrouter/openai/gpt-5:batch
openrouter/openai/o3
openrouter/openai/o3-pro
openrouter/openai/o3:batch
openrouter/tencent/hy3
vercel-ai-gateway/openai/gpt-5-batch
vercel-ai-gateway/openai/gpt-5-fast
vercel-ai-gateway/openai/gpt-5-mini-batch
vercel-ai-gateway/openai/gpt-5-mini-fast
vercel-ai-gateway/openai/gpt-5-nano-batch
vercel-ai-gateway/openai/gpt-5-pro
vercel-ai-gateway/openai/gpt-5-pro-batch
vercel-ai-gateway/openai/o3
vercel-ai-gateway/openai/o3-fast
vercel-ai-gateway/openai/o3-pro
```

</details>
