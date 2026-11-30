import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { CompleteOptions, LlmProvider } from './llm-provider.interface';
import { AnthropicProvider } from './providers/anthropic.provider';
import { OpenAiProvider } from './providers/openai.provider';
import { GeminiProvider } from './providers/gemini.provider';
import { DeepSeekProvider } from './providers/deepseek.provider';
import { GlmProvider } from './providers/glm.provider';
import { QwenProvider } from './providers/qwen.provider';
import { KimiProvider } from './providers/kimi.provider';
import { XaiProvider } from './providers/xai.provider';
import { MistralProvider } from './providers/mistral.provider';
import { MiniMaxProvider } from './providers/minimax.provider';
import { LlmProviderName, TokenUsage, addUsage } from '../common/types';

export interface StructuredResult<T> {
  result: T;
  usage: TokenUsage;
}

function extractJson(raw: string): string {
  const withoutFences = raw.replace(/```json|```/gi, '').trim();
  const start = withoutFences.indexOf('{');
  const end = withoutFences.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return withoutFences;
  return withoutFences.slice(start, end + 1);
}

@Injectable()
export class LlmService {
  private readonly logger = new Logger(LlmService.name);
  private readonly providers: Record<LlmProviderName, LlmProvider>;

  constructor(
    private readonly config: ConfigService,
    anthropic: AnthropicProvider,
    openai: OpenAiProvider,
    gemini: GeminiProvider,
    deepseek: DeepSeekProvider,
    glm: GlmProvider,
    qwen: QwenProvider,
    kimi: KimiProvider,
    xai: XaiProvider,
    mistral: MistralProvider,
    minimax: MiniMaxProvider,
  ) {
    this.providers = { anthropic, openai, gemini, deepseek, glm, qwen, kimi, xai, mistral, minimax };
  }

  resolveProvider(requested?: string): LlmProviderName {
    const fallback = (this.config.get<string>('DEFAULT_LLM_PROVIDER') || 'anthropic') as LlmProviderName;
    if (requested && requested in this.providers) return requested as LlmProviderName;
    return fallback;
  }

  /** Whether an escalation model is configured for this provider — if not, escalating would just re-run the same model for no benefit. */
  hasEscalationModel(providerName: LlmProviderName): boolean {
    return Boolean(this.config.get<string>(`${providerName.toUpperCase()}_ESCALATION_MODEL`));
  }

  /** Plain-text completion — for the conversational PR/MR chat reply, which isn't structured output. */
  async completeText(providerName: LlmProviderName, prompt: string): Promise<string> {
    const { text } = await this.callProvider(providerName, prompt);
    return text;
  }

  /**
   * One call to `providerName`, or to LLM_FALLBACK_PROVIDER if that call
   * fails (out of credits, bad key, rate limit, outage), so one provider's
   * problem doesn't stop every review.
   */
  private async callProvider(providerName: LlmProviderName, prompt: string, opts?: CompleteOptions) {
    try {
      return await this.providers[providerName].complete(prompt, opts);
    } catch (err) {
      const fallback = this.config.get<string>('LLM_FALLBACK_PROVIDER')?.trim() as LlmProviderName | undefined;
      if (!fallback || fallback === providerName || !(fallback in this.providers)) throw err;
      this.logger.warn(`${providerName} failed (${(err as Error).message.slice(0, 200)}); using ${fallback} instead`);
      return this.providers[fallback].complete(prompt, opts);
    }
  }

  /**
   * Calls the given provider and parses+validates its response against `schema`.
   * Retries once with a stricter follow-up if the first response isn't valid JSON,
   * since LLMs occasionally wrap output in prose despite instructions.
   */
  async completeStructured<T>(
    providerName: LlmProviderName,
    prompt: string,
    schema: z.ZodType<T>,
    opts?: { escalate?: boolean },
  ): Promise<StructuredResult<T>> {
    // Providers with a native JSON mode (OpenAI, Gemini) only enable it here
    // — never for completeText's free-form callers. OpenAI specifically
    // requires the literal word "json" to appear in the prompt whenever that
    // mode is on, so this appends a guaranteed mention rather than trusting
    // every prompt author to remember it (see openai.provider.ts).
    const withJsonReminder = (p: string) => (/\bjson\b/i.test(p) ? p : `${p}\n\nRespond with a JSON object.`);

    const call = (p: string) => this.callProvider(providerName, withJsonReminder(p), { ...opts, jsonMode: true });
    const parse = (text: string) => schema.parse(JSON.parse(extractJson(text)));

    // Only a reply that isn't valid JSON is retried. A timeout or an outage
    // throws from call() straight away (after the fallback provider, if one
    // is set), instead of waiting out a second full timeout on the same prompt.
    const first = await call(prompt);
    try {
      return { result: parse(first.text), usage: first.usage };
    } catch {
      const repairPrompt = `${prompt}\n\nYour previous response could not be parsed. Return ONLY a single valid JSON object matching the required shape — no markdown fences, no commentary, no trailing text.`;
      const second = await call(repairPrompt);
      return { result: parse(second.text), usage: addUsage(first.usage, second.usage) };
    }
  }
}
