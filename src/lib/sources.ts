import type { SessionSource } from '../types'

/** 세션 소스 — 화면에 늘어놓는 순서 (필터 칩·토큰 토글·AI 유형이 같이 쓴다) */
export const SESSION_SOURCES: SessionSource[] = ['claude', 'codex', 'gemini']

/** 소스 → 표시 이름 (단일 소스) — 화면과 내보내기가 같이 쓴다. Gemini 는 Antigravity(앱·CLI)와 Gemini CLI 를 묶은 이름이다. */
export const SOURCE_NAME: Record<SessionSource, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' }
