import type { Provider } from './types'
import { detectGemini, parseGemini } from '../../cli/lib/geminiParse.mjs'

export const geminiProvider: Provider = {
  id: 'gemini',
  name: 'Gemini',
  detect: detectGemini,
  parse: (content, fileName) => parseGemini(content, fileName),
}
