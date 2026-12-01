import { AIProvider } from './base';
import { AnthropicProvider } from './anthropic';
import { OpenAIProvider } from './openai';
import { CloudflareAIProvider } from './cloudflare-ai';
import { ProviderConfig, Env } from '../types';

export function createProvider(config: ProviderConfig, env: Env): AIProvider {
  switch (config.provider) {
    case 'anthropic':
      return new AnthropicProvider(config.model);

    case 'anthropic-compatible':
      if (!config.baseUrl) {
        throw new Error('baseUrl is required for anthropic-compatible provider');
      }
      return new AnthropicProvider(config.model, config.baseUrl);

    case 'google':
      // Gemini is served solely through the native passthrough at /google/*.
      // The old OpenAI<->generateContent converter is gone: it silently dropped
      // thought signatures, merged parallel calls and desynced stream indexes,
      // which is what broke tool calling.
      throw new Error(
        'google provider does not support chat() — route the request to the native ' +
          'endpoint instead (POST /google/v1beta/models/<model>:generateContent)'
      );

    case 'openai':
      return new OpenAIProvider(config.model);

    case 'openai-compatible':
      if (!config.baseUrl) {
        throw new Error('baseUrl is required for openai-compatible provider');
      }
      return new OpenAIProvider(config.model, config.baseUrl);

    case 'cloudflare-ai':
      if (!env.AI) {
        throw new Error(
          'Cloudflare AI binding not found. Make sure AI binding is configured in wrangler.toml'
        );
      }
      return new CloudflareAIProvider(config.model, env.AI);

    default:
      throw new Error(`Unknown provider: ${config.provider}`);
  }
}

export type { AIProvider };
