"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var LlmService_1;
Object.defineProperty(exports, "__esModule", { value: true });
exports.LlmService = void 0;
const common_1 = require("@nestjs/common");
const config_1 = require("@nestjs/config");
const anthropic_provider_1 = require("./providers/anthropic.provider");
const openai_provider_1 = require("./providers/openai.provider");
const gemini_provider_1 = require("./providers/gemini.provider");
const deepseek_provider_1 = require("./providers/deepseek.provider");
const glm_provider_1 = require("./providers/glm.provider");
const qwen_provider_1 = require("./providers/qwen.provider");
const kimi_provider_1 = require("./providers/kimi.provider");
const xai_provider_1 = require("./providers/xai.provider");
const mistral_provider_1 = require("./providers/mistral.provider");
const minimax_provider_1 = require("./providers/minimax.provider");
const types_1 = require("../common/types");
function extractJson(raw) {
    const withoutFences = raw.replace(/```json|```/gi, '').trim();
    const start = withoutFences.indexOf('{');
    const end = withoutFences.lastIndexOf('}');
    if (start === -1 || end === -1 || end < start)
        return withoutFences;
    return withoutFences.slice(start, end + 1);
}
let LlmService = LlmService_1 = class LlmService {
    config;
    logger = new common_1.Logger(LlmService_1.name);
    providers;
    constructor(config, anthropic, openai, gemini, deepseek, glm, qwen, kimi, xai, mistral, minimax) {
        this.config = config;
        this.providers = { anthropic, openai, gemini, deepseek, glm, qwen, kimi, xai, mistral, minimax };
    }
    resolveProvider(requested) {
        const fallback = (this.config.get('DEFAULT_LLM_PROVIDER') || 'anthropic');
        if (requested && requested in this.providers)
            return requested;
        return fallback;
    }
    hasEscalationModel(providerName) {
        return Boolean(this.config.get(`${providerName.toUpperCase()}_ESCALATION_MODEL`));
    }
    async completeText(providerName, prompt) {
        const { text } = await this.callProvider(providerName, prompt);
        return text;
    }
    async callProvider(providerName, prompt, opts) {
        try {
            return await this.providers[providerName].complete(prompt, opts);
        }
        catch (err) {
            const fallback = this.config.get('LLM_FALLBACK_PROVIDER')?.trim();
            if (!fallback || fallback === providerName || !(fallback in this.providers))
                throw err;
            this.logger.warn(`${providerName} failed (${err.message.slice(0, 200)}); using ${fallback} instead`);
            return this.providers[fallback].complete(prompt, opts);
        }
    }
    async completeStructured(providerName, prompt, schema, opts) {
        const withJsonReminder = (p) => (/\bjson\b/i.test(p) ? p : `${p}\n\nRespond with a JSON object.`);
        const call = (p) => this.callProvider(providerName, withJsonReminder(p), { ...opts, jsonMode: true });
        const parse = (text) => schema.parse(JSON.parse(extractJson(text)));
        const first = await call(prompt);
        try {
            return { result: parse(first.text), usage: first.usage };
        }
        catch {
            const repairPrompt = `${prompt}\n\nYour previous response could not be parsed. Return ONLY a single valid JSON object matching the required shape — no markdown fences, no commentary, no trailing text.`;
            const second = await call(repairPrompt);
            return { result: parse(second.text), usage: (0, types_1.addUsage)(first.usage, second.usage) };
        }
    }
};
exports.LlmService = LlmService;
exports.LlmService = LlmService = LlmService_1 = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [config_1.ConfigService,
        anthropic_provider_1.AnthropicProvider,
        openai_provider_1.OpenAiProvider,
        gemini_provider_1.GeminiProvider,
        deepseek_provider_1.DeepSeekProvider,
        glm_provider_1.GlmProvider,
        qwen_provider_1.QwenProvider,
        kimi_provider_1.KimiProvider,
        xai_provider_1.XaiProvider,
        mistral_provider_1.MistralProvider,
        minimax_provider_1.MiniMaxProvider])
], LlmService);
//# sourceMappingURL=llm.service.js.map