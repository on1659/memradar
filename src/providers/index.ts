import type { Provider } from './types'
import type { Session } from '../types'
import { claudeProvider } from './claude'
import { codexProvider } from './codex'
import { geminiProvider } from './gemini'

const providers: Provider[] = [
  codexProvider,
  // Gemini CLI 로그에도 "sessionId" 가 있어 Claude 보다 먼저 판별한다
  geminiProvider,
  claudeProvider,
]

export function detectAndParse(content: string, fileName: string): Session | null {
  for (const provider of providers) {
    if (provider.detect(content)) {
      const session = provider.parse(content, fileName)
      if (session) return session
    }
  }
  return null
}

export function registerProvider(provider: Provider) {
  providers.push(provider)
}

export { type Provider } from './types'
