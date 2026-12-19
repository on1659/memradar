/**
 * geminiParse 타입 선언 — 구현(단일 소스)은 인접한 geminiParse.mjs.
 *
 * mjs/TS 경계 계약: cli/index.mjs 와 src/providers/gemini.ts 가 같은 구현을 쓴다
 * (modelAttribution.d.mts 전례).
 */
import type { Session } from '../../src/types'

/** 파일 내용만으로는 알 수 없어 경로를 아는 쪽(CLI)이 넘기는 값 */
export interface GeminiParseOptions {
  cwd?: string
  /** Gemini CLI 로그는 형식으로 알 수 있어 무시된다 */
  geminiClient?: Session['geminiClient']
}

/** Antigravity(앱 · CLI) 또는 Gemini CLI 로그인가 — 앞 1200자만 본다. Claude 판별보다 먼저 불러야 한다 */
export declare function detectGemini(content: string): boolean

/** 하위 에이전트의 대화이거나 메시지가 없으면 null */
export declare function parseGemini(content: string, fileName: string, options?: GeminiParseOptions): Session | null

/** Antigravity transcript 경로면 `<대화 uuid>.jsonl`, 아니면 basename (`/` · `\` 모두 처리) */
export declare function sessionFileNameFromPath(path: string): string
