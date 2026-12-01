import { RouteConfig, ProviderConfig, Env, OpenAIChatRequest, ProviderResponse } from './types';
import { TokenManager } from './token-manager';
import { ProxyError } from './utils/error-handler';
// Routes ship inside the Worker script, so they are not subject to the 5.1 kB
// limit Cloudflare puts on text bindings. See scripts/generate-routes.mjs.
import bundledRoutes from '../routes.json';

/**
 * Google is native-only.
 *
 * The previous OpenAI-format converter emitted `generateContent` payloads that
 * lost thought signatures, coalesced parallel tool calls and desynced stream
 * indexes — so tool calling was never reliably fixable inside the translation
 * layer. Gemini traffic now goes through the transparent `/google/*` mount
 * (see src/native/google.ts); this filter keeps mixed routes working instead of
 * failing the whole request when a route also lists a google provider.
 */
function isGoogleNativeOnly(provider: ProviderConfig): boolean {
  return provider.provider === 'google';
}

export class Router {
  private routes: RouteConfig;

  constructor(private env: Env) {
    this.routes = this.parseRoutesConfig();
  }

  /**
   * Get list of available models
   */
  getAvailableModels(): Array<{
    id: string;
    object: string;
    owned_by: string;
    permission: string[];
  }> {
    const models = Object.keys(this.routes);
    return models.map((model) => ({
      id: model,
      object: 'model',
      owned_by: 'ai-worker-proxy',
      permission: [],
    }));
  }

  /**
   * Read-only view of the whole routing table. Used by the native Google
   * passthrough to look up aliases and google-backed credentials.
   */
  getRoutes(): RouteConfig {
    return this.routes;
  }

  /**
   * Get provider configurations for a given model name
   */
  getProvidersForModel(model: string): ProviderConfig[] {
    // Check exact match first
    if (this.routes[model]) {
      const providers = this.routes[model];
      if (!Array.isArray(providers) || providers.length === 0) {
        throw new ProxyError(`No providers configured for model: ${model}`, 404);
      }
      return providers;
    }

    throw new ProxyError(`No providers configured for model: ${model}`, 404);
  }

  /**
   * Execute request with provider fallback
   * Will try providers in order until one succeeds.
   *
   * @param preferredType - If set, reorder providers so that matching type(s) come first.
   *                        For example, 'openai' moves openai/openai-compatible to the front.
   */
  async executeWithFallback(
    request: OpenAIChatRequest,
    preferredType?: 'openai' | 'anthropic',
    overrideProviders?: ProviderConfig[]
  ): Promise<ProviderResponse> {
    const model = request.model;
    if (!model) {
      throw new ProxyError('Model name is required', 400);
    }

    const configured = overrideProviders ?? this.getProvidersForModel(model);

    // Google routes are native-only; see isGoogleNativeOnly().
    const providers = configured.filter((p) => !isGoogleNativeOnly(p));

    if (providers.length === 0) {
      return {
        success: false,
        error:
          `Model "${model}" is backed by a google provider only. Gemini is served ` +
          `natively — call POST /google/v1beta/models/<model>:generateContent ` +
          `(see README: "Google Generative AI 原生直通").`,
        statusCode: 400,
      };
    }

    // Reorder: preferred type first, rest after
    const orderedProviders = preferredType
      ? this.sortByPreferredType(providers, preferredType)
      : providers;

    console.log(`[Router] Model "${model}" has ${providers.length} provider(s) configured`);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let lastError: any = null;
    let lastStatusCode: number | undefined;

    // Try each provider in order
    for (let i = 0; i < orderedProviders.length; i++) {
      const config = orderedProviders[i];
      console.log(
        `[Router] Trying provider ${i + 1}/${providers.length}: ${config.provider}/${config.model}`
      );

      try {
        const manager = new TokenManager(config, this.env);
        const response = await manager.executeWithRotation(request);

        if (response.success) {
          console.log(`[Router] Success with provider: ${config.provider}/${config.model}`);
          return response;
        }

        lastError = response.error;
        if (response.statusCode) {
          lastStatusCode = response.statusCode;
        }
        console.log(
          `[Router] Provider ${config.provider}/${config.model} failed: ${response.error}`
        );
      } catch (error) {
        lastError = error;
        const status =
          (error as { status?: number; statusCode?: number } | null)?.status ??
          (error as { statusCode?: number } | null)?.statusCode;
        if (status) {
          lastStatusCode = status;
        }
        console.error(`[Router] Provider ${config.provider}/${config.model} exception:`, error);
      }
    }

    // All providers failed — propagate the last upstream status code instead of
    // always returning 500, so clients can tell bad requests (400) and bad keys
    // (401) apart from proxy failures.
    return {
      success: false,
      error: `All providers failed. Last error: ${lastError?.message || lastError || 'Unknown error'}`,
      statusCode: lastStatusCode ?? 500,
    };
  }

  /**
   * Sort providers so that entries matching the preferred type come first.
   * E.g. preferredType='openai' puts openai and openai-compatible before all others.
   * The relative order within each group is preserved from the original array.
   */
  private sortByPreferredType(
    providers: ProviderConfig[],
    preferredType: 'openai' | 'anthropic'
  ): ProviderConfig[] {
    const preferred = providers.filter(
      (p) => p.provider === preferredType || p.provider === `${preferredType}-compatible`
    );
    const rest = providers.filter(
      (p) => p.provider !== preferredType && p.provider !== `${preferredType}-compatible`
    );
    return [...preferred, ...rest];
  }

  /**
   * Routes come from the bundled routes.json. A non-empty ROUTES_CONFIG
   * binding still wins, so existing deployments that inject their routing
   * table as a var or secret keep working.
   */
  private parseRoutesConfig(): RouteConfig {
    const configStr = this.env.ROUTES_CONFIG?.trim();
    if (!configStr) {
      return bundledRoutes as RouteConfig;
    }

    try {
      const config = JSON.parse(configStr) as RouteConfig;
      console.log(`[Router] ROUTES_CONFIG override with ${Object.keys(config).length} route(s)`);
      return config;
    } catch (error) {
      console.error('[Router] Failed to parse ROUTES_CONFIG:', error);
      throw new ProxyError('Invalid ROUTES_CONFIG', 500);
    }
  }
}
