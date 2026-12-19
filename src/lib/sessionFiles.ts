/**
 * 웹 업로드에서 읽을 세션 로그 고르기 — 이름·경로만 본다 (고르기 전에 내용을 읽지 않는다).
 * React 없는 순수 함수 (DropZone 이 쓴다).
 */

/** Antigravity 대화 기록 — brain/<uuid>/.system_generated/logs/ 바로 아래의 두 파일만 (chunks 등 나머지는 제외) */
const ANTIGRAVITY_LOG = /(^|\/)brain\/[^/]+\/\.system_generated\/logs\/transcript(_full)?\.jsonl$/
/** Gemini CLI 대화 기록 */
const GEMINI_CLI_LOG = /(^|\/)tmp\/[^/]+\/chats\/session-[^/]+\.jsonl?$/
/** `.gemini` 대신 그 아래 폴더만 골랐을 때의 첫 폴더 이름 */
const GEMINI_FOLDERS = ['gemini', 'antigravity', 'antigravity-cli', 'brain']

function normalizeRelativePath(relativePath?: string) {
  return (relativePath || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
}

/** 파일 이름만으로 거르는 1차 조건 — `.json` 은 Gemini CLI 의 session-*.json 만 */
export function isSessionLogName(name: string): boolean {
  return name.endsWith('.jsonl') || /^session-.+\.json$/.test(name)
}

function isSessionLogPath(name: string, relativePath?: string): boolean {
  if (!isSessionLogName(name)) return false

  const normalizedPath = normalizeRelativePath(relativePath)
  if (!normalizedPath) return true
  if (normalizedPath.includes('/subagents/')) return false

  const segments = normalizedPath.split('/').filter(Boolean)
  const firstSegment = segments[0]
  // 낱개 파일
  if (segments.length === 1) return true
  // `.gemini` 에는 설정·토큰·작업 산출물이 섞여 있어 대화 기록 두 종류만 받는다
  if (segments.includes('.gemini') || segments.includes('.system_generated') || GEMINI_FOLDERS.includes(firstSegment)) {
    return ANTIGRAVITY_LOG.test(normalizedPath) || GEMINI_CLI_LOG.test(normalizedPath)
  }
  if (!name.endsWith('.jsonl')) return GEMINI_CLI_LOG.test(normalizedPath)
  if (segments.includes('projects') || segments.includes('sessions')) return true
  if (firstSegment === '.claude' || firstSegment === 'claude' || firstSegment === '.codex' || firstSegment === 'codex') {
    return false
  }

  return true
}

/**
 * 후보 중 세션 로그만 고른다. 같은 대화가 두 파일로 있으면 하나만 남긴다 —
 * Antigravity 는 transcript_full.jsonl, Gemini CLI 는 .jsonl 이 우선.
 */
export function selectSessionFiles<T extends { file: { name: string }; relativePath?: string }>(candidates: T[]): T[] {
  const picked = candidates.filter((c) => isSessionLogPath(c.file.name, c.relativePath))
  const paths = new Set(picked.map((c) => normalizeRelativePath(c.relativePath)))

  return picked.filter((c) => {
    const path = normalizeRelativePath(c.relativePath)
    const preferred = path.replace(/\.json$/, '.jsonl').replace(/(\/\.system_generated\/logs)\/transcript\.jsonl$/, '$1/transcript_full.jsonl')
    return preferred === path || !paths.has(preferred)
  })
}
