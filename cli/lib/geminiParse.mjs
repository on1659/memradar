/**
 * geminiParse — Gemini 세션 로그 파서 (단일 소스)
 *
 * cli/index.mjs 와 src/providers/gemini.ts 가 이 모듈 하나를 공유한다. Claude·Codex 처럼
 * 파서를 두 벌 두지 않는다 (cli/index.mjs 가 TypeScript 를 import 할 수 없어 구현은 plain ESM,
 * 인접한 geminiParse.d.mts 가 공유 스키마다 — modelAttribution.mjs 전례).
 *
 * 로그는 두 형식이고, 둘 다 같은 메시지 목록으로 맞춘 뒤 buildSession 하나로 세션을 만든다:
 *  - Antigravity (앱 · CLI `agy`) — transcript_full.jsonl, 한 줄이 한 단계(step)
 *  - Gemini CLI — 구형 session-*.json 한 덩어리 / 신형 session-*.jsonl 을 이어 쓰는 기록
 *
 * 원칙: 네트워크 I/O 0, 외부 의존성 0, 파일시스템 접근 0 — Node 18 / 브라우저 공용.
 */
import { createModelResponseCounter, isAggregatableModel } from './modelAttribution.mjs'
import { createStyleSignalCollector } from './styleSignals.mjs'

const ANTIGRAVITY_HEAD_RE = /^\s*\{"step_index":\d+,"source":"/
// Gemini CLI 는 구형·신형 모두 이 두 필드로 시작한다. Claude 로그에도 "sessionId" 가 있어 최상위 첫머리만 본다.
const GEMINI_CLI_HEAD_RE = /^\s*\{\s*"sessionId"\s*:\s*"[^"]*"\s*,\s*"projectHash"\s*:\s*"/

export function detectGemini(content) {
  const first = content.slice(0, 1200)
  return ANTIGRAVITY_HEAD_RE.test(first) || GEMINI_CLI_HEAD_RE.test(first)
}

const ANTIGRAVITY_PATH_RE = /([^/\\]+)[/\\]\.system_generated[/\\]logs[/\\]transcript(?:_full)?\.jsonl$/

/** Antigravity 는 파일명이 모두 같아서 대화 폴더 이름(uuid)을 파일명으로 쓴다. 그 밖의 경로는 basename */
export function sessionFileNameFromPath(filePath) {
  const conversation = filePath.match(ANTIGRAVITY_PATH_RE)
  return conversation ? `${conversation[1]}.jsonl` : filePath.split(/[/\\]/).pop()
}

export function parseGemini(content, fileName, options = {}) {
  return ANTIGRAVITY_HEAD_RE.test(content.slice(0, 1200))
    ? parseAntigravity(content, fileName, options)
    : parseGeminiCli(content, fileName, options)
}

/** 큰 로그를 줄 배열로 펼치지 않고 한 줄씩 넘긴다 */
function forEachLine(content, visit) {
  let start = 0
  while (start < content.length) {
    const newline = content.indexOf('\n', start)
    const end = newline === -1 ? content.length : newline
    if (end > start) visit(content.slice(start, end))
    start = end + 1
  }
}

// ── Antigravity ──────────────────────────────────────────────────────────────

// 용량의 대부분인 도구 결과와 시스템 단계는 JSON 으로 풀지 않고 건너뛴다
const ANTIGRAVITY_SKIP_RE = /^\{"step_index":\d+,"source":"[A-Z_]+","type":"(?:GENERIC|SYSTEM_MESSAGE|CHECKPOINT)"/
const ANTIGRAVITY_META_RE = /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/\1>/g

function antigravityUserText(content) {
  const request = content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)
  return (request ? request[1] : content.replace(ANTIGRAVITY_META_RE, '')).trim()
}

function parseAntigravity(content, fileName, options) {
  const messages = []
  forEachLine(content, (line) => {
    if (ANTIGRAVITY_SKIP_RE.test(line)) return
    try {
      const step = JSON.parse(line)
      const text = typeof step.content === 'string' ? step.content : ''
      if (step.type === 'USER_INPUT') {
        messages.push({ role: 'user', text: antigravityUserText(text), timestamp: step.created_at || '', toolUses: [] })
      } else if (step.type === 'PLANNER_RESPONSE') {
        messages.push({
          role: 'assistant',
          text: text.trim(),
          timestamp: step.created_at || '',
          model: step.model,
          // input_tokens 는 캐시를 뺀 값이다
          tokens: {
            input: step.input_tokens || 0,
            output: step.output_tokens || 0,
            cachedInput: step.cache_read_tokens || 0,
          },
          toolUses: (step.tool_calls || []).map((call) => call.name),
        })
      }
    } catch { }
  })

  // 사용자 입력이 없으면 하위 에이전트의 대화다 — Claude 의 subagents 처럼 세지 않는다
  if (!messages.some((message) => message.role === 'user')) return null

  // 대화 ID 는 본문에 없고 경로에만 있다. 낱개로 올린 파일은 이름이 모두 같아 시작 시각으로 구분한다
  const id = /^transcript.*\.jsonl$/.test(fileName)
    ? `antigravity-${messages[0].timestamp}`
    : fileName.replace(/\.jsonl$/, '')
  return buildSession(messages, id, fileName, options)
}

// ── Gemini CLI ───────────────────────────────────────────────────────────────

/** CLI 가 사용자 메시지 자리에 끼워 넣는 문맥 */
const GEMINI_CLI_CONTEXT_RE = /^<(?:session_context|hook_context)>/

function partsText(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (typeof part === 'string' ? part : part && !part.thought && typeof part.text === 'string' ? part.text : ''))
    .join('')
    .trim()
}

/**
 * 이어 쓰기 기록을 재생해 마지막 상태의 메시지 목록을 만든다.
 * 같은 id 는 자리를 지킨 채 교체되고, `$rewindTo` · `$patch` · `$set` 이 앞선 기록을 고친다.
 */
function replayGeminiCli(content) {
  const records = new Map()
  let meta = {}

  // 도구 결과 본문은 들고 있지 않는다
  const put = (record) => {
    if (!record || typeof record.id !== 'string') return
    const { id, type, timestamp, model, tokens, content: body, displayContent, toolCalls } = record
    records.set(id, {
      type, timestamp, model, tokens, content: body, displayContent,
      toolUses: (toolCalls || []).map((call) => call.name),
    })
  }

  const patchContent = (patch) => {
    const record = records.get(patch?.id)
    if (record && patch.content !== undefined) record.content = patch.content
  }

  const apply = (record) => {
    if (typeof record.$rewindTo === 'string') {
      const ids = [...records.keys()]
      // 없는 id 로 되감으면 전부 지운다 (indexOf 가 -1)
      for (const id of ids.slice(Math.max(0, ids.indexOf(record.$rewindTo)))) records.delete(id)
    } else if (record.$patch) {
      const { updates = [], removeIds = [], orderIds = [] } = record.$patch
      patchContent(record.$patch)
      updates.forEach(patchContent)
      for (const id of removeIds) records.delete(id)
      // 순서에 적히지 않은 메시지는 앞에 남고, 적힌 것은 그 순서로 뒤에 온다
      for (const id of orderIds) {
        const moved = records.get(id)
        if (!moved) continue
        records.delete(id)
        records.set(id, moved)
      }
    } else if (typeof record.id === 'string') {
      put(record)
    } else if (record.$set) {
      const { messages, ...rest } = record.$set
      if (Array.isArray(messages)) {
        records.clear()
        messages.forEach(put)
      }
      meta = { ...meta, ...rest }
    } else if (typeof record.sessionId === 'string') {
      const { messages, ...rest } = record
      if (Array.isArray(messages)) messages.forEach(put)
      meta = { ...meta, ...rest }
    }
  }

  // 구형은 들여쓴 JSON 한 덩어리라 첫 줄이 `{` 뿐이다
  if (/^\s*\{\s*\n/.test(content)) apply(JSON.parse(content))
  else {
    forEachLine(content, (line) => {
      try {
        apply(JSON.parse(line))
      } catch { }
    })
  }
  return { meta, records: [...records.values()] }
}

function parseGeminiCli(content, fileName, options) {
  let replayed
  try {
    replayed = replayGeminiCli(content)
  } catch {
    return null
  }
  const { meta, records } = replayed
  if (meta.kind === 'subagent') return null

  const messages = []
  for (const record of records) {
    const timestamp = record.timestamp || ''
    if (record.type === 'user') {
      // content 에는 @파일 의 내용까지 붙어 있어, 사용자가 친 그대로인 displayContent 를 먼저 쓴다
      const text = partsText(record.displayContent) || partsText(record.content)
      // 글이 없는 user 기록은 도구 결과다
      if (!text || GEMINI_CLI_CONTEXT_RE.test(text)) continue
      messages.push({ role: 'user', text, timestamp, toolUses: [] })
    } else if (record.type === 'gemini') {
      const tokens = record.tokens
      messages.push({
        role: 'assistant',
        text: partsText(record.content),
        timestamp,
        model: record.model,
        // input 은 캐시를 포함한 값이라 빼고, 도구 결과·생각 토큰은 각각 입력·출력에 더한다
        tokens: tokens
          ? {
              input: Math.max(0, (tokens.input || 0) - (tokens.cached || 0)) + (tokens.tool || 0),
              output: (tokens.output || 0) + (tokens.thoughts || 0),
              cachedInput: tokens.cached || 0,
            }
          : undefined,
        toolUses: record.toolUses,
      })
    }
  }
  return buildSession(messages, meta.sessionId, fileName, { ...options, geminiClient: 'gemini-cli' })
}

// ── 공통 ─────────────────────────────────────────────────────────────────────

/** 병합 이전 메시지 목록 → Session. 병합·모델 집계 규칙은 Codex 파서와 같다 */
function buildSession(messages, id, fileName, { cwd = '', geminiClient }) {
  const modelCounter = createModelResponseCounter()
  const styleCollector = createStyleSignalCollector('gemini')
  const merged = []
  // merged 와 같은 인덱스 — 블록별 등장 순 distinct 모델 누산기
  const blockModels = []
  let model = ''

  for (const message of messages) {
    styleCollector.collect(message)
    const { tokens } = message
    // 글도 도구도 없어도 토큰을 쓴 응답은 남긴다 — 메시지 합계와 세션 합계가 어긋나지 않게
    if (!message.text && message.toolUses.length === 0 && !(tokens?.input || tokens?.output || tokens?.cachedInput)) continue
    if (message.role === 'assistant') {
      modelCounter.add(message.model, null)
      model = message.model || model
    }

    const previous = merged[merged.length - 1]
    if (previous && previous.role === message.role) {
      previous.text = previous.text && message.text ? `${previous.text}\n\n${message.text}` : previous.text || message.text
      previous.timestamp = previous.timestamp || message.timestamp
      for (const name of message.toolUses) previous.toolUses.push(name)
      if (tokens) {
        previous.tokens ??= { input: 0, output: 0, cachedInput: 0 }
        previous.tokens.input += tokens.input
        previous.tokens.output += tokens.output
        previous.tokens.cachedInput += tokens.cachedInput
      }
      if (!previous.model && message.model) previous.model = message.model
      const bm = blockModels[blockModels.length - 1]
      if (isAggregatableModel(message.model) && !bm.includes(message.model)) bm.push(message.model)
    } else {
      merged.push(message)
      blockModels.push(isAggregatableModel(message.model) ? [message.model] : [])
    }
  }
  if (merged.length === 0) return null

  // 2종 이상인 블록에만 models 방출 — src/parser.ts 와 동일
  for (let i = 0; i < merged.length; i++) {
    if (blockModels[i].length >= 2) merged[i].models = blockModels[i]
  }

  const totalTokens = { input: 0, output: 0, cachedInput: 0 }
  for (const { tokens } of merged) {
    if (!tokens) continue
    totalTokens.input += tokens.input
    totalTokens.output += tokens.output
    totalTokens.cachedInput += tokens.cachedInput
  }

  const modelResponses = modelCounter.finalize()
  const styleSignals = styleCollector.finalize()

  return {
    id,
    fileName,
    source: 'gemini',
    ...(geminiClient ? { geminiClient } : {}),
    messages: merged,
    startTime: merged[0].timestamp,
    endTime: merged[merged.length - 1].timestamp,
    cwd,
    version: '',
    model,
    totalTokens,
    messageCount: {
      user: merged.filter((message) => message.role === 'user').length,
      assistant: merged.filter((message) => message.role === 'assistant').length,
    },
    // 모델별 응답 수 — 모델명 + 정수만 (식별자 없음)
    ...(modelResponses ? { modelResponses } : {}),
    ...(styleSignals ? { styleSignals } : {}),
  }
}
