import {
  BackendError, readCompletionPayload, responseError, v1Root,
  type GenerateRequest, type GenerateResult, type Generator,
} from './generator.ts'
import { readCompletionResponse } from './stream.ts'

interface ChatConfig {
  readonly baseURL: string
  readonly model: string
  readonly apiKey?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly loopGuard?: boolean
}

/** Preserve the harness tool protocol while letting the server apply its own chat template. */
export class OpenAIChatClient implements Generator {
  readonly chat = true
  private readonly config: ChatConfig
  private readonly url: string

  constructor(config: ChatConfig) {
    this.config = config
    this.url = v1Root(config.baseURL) + '/chat/completions'
  }

  async generate(request: GenerateRequest, onDelta?: (text: string) => void): Promise<GenerateResult> {
    const { apiKey, headers, model, loopGuard } = this.config
    const { sampling, messages, maxTokens, stops } = request
    if (!messages?.length) throw new BackendError('Chat Completions requires messages', 'INVALID_REQUEST')
    const controller = new AbortController()
    const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal
    const body = {
      model, messages, max_completion_tokens: maxTokens,
      temperature: sampling.temperature, top_p: sampling.topP,
      presence_penalty: sampling.presencePenalty, frequency_penalty: sampling.frequencyPenalty,
      ...request.logprobs ? { stream: false, logprobs: true } : { stream: true, stream_options: { include_usage: true } },
    }
    const response = await fetch(this.url, {
      method: 'POST', signal, body: JSON.stringify(body),
      headers: { ...headers, 'content-type': 'application/json', ...apiKey ? { authorization: 'Bearer ' + apiKey } : {} },
    })
    if (!response.ok) throw await responseError(response, apiKey)
    const json = request.logprobs === true || response.headers.get('content-type')?.includes('application/json') === true
    return readCompletionResponse(response, json, data => {
      const { text, ...metadata } = readCompletionPayload(data)
      return { ...metadata, delta: text }
    }, {
      stops, maxTokens, loopGuard: loopGuard ?? true, onDelta, abort: () => controller.abort(),
    })
  }
}
