#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * Gemini 로그 파서 어설션 테스트 (외부 의존성 0, node:assert 만 사용)
 *
 * 실행: npx tsx tests/gemini-parse.test.mts
 * 종료 코드: 모두 통과 → 0, 하나라도 실패 → 1
 *
 * 범위: cli/lib/geminiParse.mjs (web · CLI 공용) — 모두 합성 데이터
 *  - 판별 — Claude · Codex 로그를 Gemini 로 오인하지 않고, 그 반대도 아니다
 *  - Antigravity — 사용자 말 추출, 토큰, 병합, 하위 에이전트 제외, 대화 ID
 *  - Gemini CLI — 구형 JSON, 신형 이어 쓰기 기록의 재생, 토큰 환산
 * 파일 찾기(`.json`+`.jsonl` 중복, full/잘린 판)와 작업 폴더는 tests/harness-cli.mjs 가 본다.
 */
import assert from 'node:assert/strict'
import { detectGemini, parseGemini, sessionFileNameFromPath } from '../cli/lib/geminiParse.mjs'
import { detectAndParse } from '../src/providers/index.ts'

// --- 미니 테스트 러너 -----------------------------------------------------
let passed = 0
let failed = 0

function test(name: string, fn: () => void): void {
  try {
    fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    failed++
    const msg = e instanceof Error ? e.message : String(e)
    console.log(`  ✗ ${name}\n    ${msg}`)
  }
}

type Extra = Record<string, unknown>
const jsonl = (records: unknown[]) => records.map((record) => JSON.stringify(record)).join('\n') + '\n'

/** 메시지 토큰의 합이 세션 합계와 같은가 */
function assertTokensAddUp(session: NonNullable<ReturnType<typeof parseGemini>>): void {
  const sum = { input: 0, output: 0, cachedInput: 0 }
  for (const { tokens } of session.messages) {
    sum.input += tokens?.input ?? 0
    sum.output += tokens?.output ?? 0
    sum.cachedInput += tokens?.cachedInput ?? 0
  }
  assert.deepEqual(sum, session.totalTokens)
}

// --- Antigravity 픽스처 헬퍼 ------------------------------------------------
const UUID = '11111111-2222-3333-4444-555555555555'
const step = (source: string, type: string, extra: Extra) => ({ source, type, status: 'DONE', created_at: '2026-12-01T10:00:00Z', ...extra })
const ask = (text: string, extra: Extra = {}) => step('USER_EXPLICIT', 'USER_INPUT', {
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-01.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\n모델 변경\n</USER_SETTINGS_CHANGE>`,
  ...extra,
})
const answer = (content: string | undefined, tools: string[] = [], extra: Extra = {}) => step('MODEL', 'PLANNER_RESPONSE', {
  ...(content === undefined ? {} : { content }),
  model: 'gemini-4-neon-high', input_tokens: 100, cache_read_tokens: 1000, output_tokens: 10,
  ...(tools.length ? { tool_calls: tools.map((name) => ({ name, args: {} })) } : {}),
  thinking: '속으로 한 생각',
  ...extra,
})
const toolResult = () => step('MODEL', 'GENERIC', { content: '도구 결과 본문' })
const system = (content = '시스템 안내') => step('SYSTEM', 'SYSTEM_MESSAGE', { content })
const transcript = (steps: object[]) => jsonl(steps.map((s, i) => ({ step_index: i, ...s })))

// --- Gemini CLI 픽스처 헬퍼 -------------------------------------------------
const HEADER = { sessionId: 'cli-session-1', projectHash: 'abc123', startTime: '2026-12-01T09:00:00.000Z', lastUpdated: '2026-12-01T09:00:00.000Z' }
const gUser = (id: string, content: unknown, extra: Extra = {}) => ({ id, timestamp: '2026-12-01T09:00:01.000Z', type: 'user', content, ...extra })
const gSay = (id: string, content: unknown, extra: Extra = {}) => ({ id, timestamp: '2026-12-01T09:00:02.000Z', type: 'gemini', content, model: 'gemini-3-pro', ...extra })
const texts = (records: unknown[]) => parseGemini(jsonl([HEADER, ...records]), 'session-a.jsonl')?.messages.map((m) => m.text)

// === 판별 ===================================================================
console.log('\n[판별]')

const CLAUDE_TEXT = jsonl([
  { type: 'user', sessionId: 'claude-1', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: '{"sessionId":"x","projectHash":"y"} 이 로그가 뭐야? {"step_index":0,"source":"MODEL"}' } },
  { type: 'assistant', sessionId: 'claude-1', timestamp: '2026-12-01T10:00:01Z', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: '답' }] } },
])
const CODEX_TEXT = jsonl([
  { timestamp: '2026-12-01T10:00:00Z', type: 'session_meta', payload: { id: 'codex-1', cwd: '/work' } },
  { timestamp: '2026-12-01T10:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '"projectHash" "sessionId"' }] } },
])
const LEGACY_TEXT = JSON.stringify({ ...HEADER, messages: [gUser('u1', '안녕'), gSay('g1', '안녕하세요')] }, null, 2)

test('세 형식을 모두 Gemini 로 판별한다', () => {
  for (const text of [transcript([ask('안녕'), answer('네')]), LEGACY_TEXT, jsonl([HEADER, gUser('u1', '안녕')])]) {
    assert.equal(detectGemini(text), true)
    assert.equal(detectAndParse(text, 'x.jsonl')?.source, 'gemini')
  }
})

test('Gemini 로그 이야기를 하는 Claude · Codex 로그를 Gemini 로 오인하지 않는다', () => {
  assert.equal(detectGemini(CLAUDE_TEXT), false)
  assert.equal(detectGemini(CODEX_TEXT), false)
  assert.equal(detectAndParse(CLAUDE_TEXT, 'a.jsonl')?.source, 'claude')
  assert.equal(detectAndParse(CODEX_TEXT, 'b.jsonl')?.source, 'codex')
})

// === Antigravity ============================================================
console.log('\n[Antigravity]')

test('사용자의 말과 응답만 메시지가 되고, 연속 응답은 합쳐진다', () => {
  const s = parseGemini(transcript([
    ask('버튼을 고쳐줘'), system(), answer('먼저 볼게요.', ['read_file', 'read_file']), toolResult(), answer(undefined, ['edit_file']), toolResult(),
    step('SYSTEM', 'CHECKPOINT', { content: '요약' }), answer('고쳤습니다.'),
  ]), `${UUID}.jsonl`, { geminiClient: 'antigravity', cwd: '/work/alpha' })
  assert.ok(s)
  assert.equal(s.id, UUID)
  assert.equal(s.source, 'gemini')
  assert.equal(s.geminiClient, 'antigravity')
  assert.equal(s.cwd, '/work/alpha')
  assert.deepEqual(s.messageCount, { user: 1, assistant: 1 })
  assert.equal(s.messages[0].text, '버튼을 고쳐줘')
  assert.equal(s.messages[1].text, '먼저 볼게요.\n\n고쳤습니다.', '도구 결과·생각·시스템 문구는 들어가지 않는다')
  assert.deepEqual(s.messages[1].toolUses, ['read_file', 'read_file', 'edit_file'])
  assert.deepEqual(s.modelResponses, { 'gemini-4-neon-high': 3 })
  assert.deepEqual(s.totalTokens, { input: 300, output: 30, cachedInput: 3000 }, 'input_tokens 는 이미 캐시를 뺀 값이다')
  assertTokensAddUp(s)
})

test('태그가 없으면 전체를 쓰되 메타 블록은 걷어 낸다', () => {
  const s = parseGemini(transcript([
    step('USER_EXPLICIT', 'USER_INPUT', { content: '그냥 보낸 말\n<ADDITIONAL_METADATA>시각</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>설정</USER_SETTINGS_CHANGE>' }),
    answer('네'),
  ]), `${UUID}.jsonl`)
  assert.equal(s?.messages[0].text, '그냥 보낸 말')
})

test('한 블록 안에서 모델이 바뀌면 models 에 남는다', () => {
  const s = parseGemini(transcript([ask('해줘'), answer('하나'), answer('둘', [], { model: 'claude-sonnet-5-5-high' })]), `${UUID}.jsonl`)
  assert.deepEqual(s?.messages[1].models, ['gemini-4-neon-high', 'claude-sonnet-5-5-high'])
  assert.equal(s?.model, 'claude-sonnet-5-5-high')
})

test('글도 도구도 없이 끝난 응답의 토큰도 잃지 않는다', () => {
  const s = parseGemini(transcript([ask('하나'), answer(undefined, [], { status: 'CANCELED' }), ask('둘'), answer('네')]), `${UUID}.jsonl`)
  assert.ok(s)
  assert.deepEqual(s.messageCount, { user: 2, assistant: 2 })
  assert.equal(s.totalTokens.output, 20)
  assertTokensAddUp(s)
})

test('하위 에이전트의 대화(사용자 입력 없음)는 null', () => {
  assert.equal(parseGemini(transcript([system('부모가 맡긴 일'), answer('했습니다.', ['send_message'])]), `${UUID}.jsonl`), null)
})

test('깨진 줄은 건너뛴다', () => {
  const s = parseGemini(transcript([ask('해줘'), answer('네')]) + '{"step_index":2,"source":"MODEL","type":"PLANNER_RES', `${UUID}.jsonl`)
  assert.deepEqual(s?.messageCount, { user: 1, assistant: 1 })
})

test('경로에서 대화 ID 를 얻고, 낱개로 올린 파일은 시작 시각으로 구분한다', () => {
  assert.equal(sessionFileNameFromPath(`/Users/a/.gemini/antigravity/brain/${UUID}/.system_generated/logs/transcript_full.jsonl`), `${UUID}.jsonl`)
  assert.equal(sessionFileNameFromPath(`C:\\Users\\a\\.gemini\\antigravity\\brain\\${UUID}\\.system_generated\\logs\\transcript.jsonl`), `${UUID}.jsonl`)
  assert.equal(sessionFileNameFromPath('/Users/a/.claude/projects/p/abc.jsonl'), 'abc.jsonl')
  assert.equal(sessionFileNameFromPath('transcript_full.jsonl'), 'transcript_full.jsonl')
  const first = parseGemini(transcript([ask('하나'), answer('네')]), 'transcript_full.jsonl')
  const second = parseGemini(transcript([ask('둘', { created_at: '2026-12-02T10:00:00Z' }), answer('네')]), 'transcript_full.jsonl')
  assert.notEqual(first?.id, second?.id)
})

// === Gemini CLI =============================================================
console.log('\n[Gemini CLI]')

test('구형 — JSON 한 덩어리를 읽고 안내·오류 메시지는 뺀다', () => {
  const s = parseGemini(JSON.stringify({
    ...HEADER,
    messages: [
      gUser('u1', '고쳐줘'), { id: 'i1', timestamp: '', type: 'info', content: '안내' },
      gSay('g1', '고쳤습니다.', { toolCalls: [{ id: 't1', name: 'replace', args: {}, result: '큰 결과' }] }),
      { id: 'e1', timestamp: '', type: 'error', content: '오류' }, { id: 'w1', timestamp: '', type: 'warning', content: '경고' },
    ],
  }, null, 2), 'session-a.json')
  assert.ok(s)
  assert.equal(s.id, 'cli-session-1')
  assert.equal(s.geminiClient, 'gemini-cli')
  assert.deepEqual(s.messages.map((m) => [m.role, m.text, m.toolUses]), [['user', '고쳐줘', []], ['assistant', '고쳤습니다.', ['replace']]])
})

test('토큰 — 캐시를 빼고 도구·생각 토큰을 더한다', () => {
  const s = parseGemini(jsonl([
    HEADER, gUser('u1', '안녕'),
    gSay('g1', '네', { tokens: { input: 1000, output: 50, cached: 800, thoughts: 30, tool: 5, total: 1085 } }),
    gSay('g2', '하나 더', { tokens: { input: 10, output: 1, cached: 20, total: 11 } }),
    gSay('g3', '토큰 기록 없음', { tokens: null }),
  ]), 'session-a.jsonl')
  assert.ok(s)
  assert.deepEqual(s.totalTokens, { input: 205, output: 81, cachedInput: 820 })
  assertTokensAddUp(s)
})

test('신형 — 같은 id 는 제자리에서 교체된다', () => {
  assert.deepEqual(texts([gUser('u1', '하나'), gSay('g1', '쓰는 중'), gUser('u2', '둘'), gSay('g1', '다 씀')]), ['하나', '다 씀', '둘'])
})

test('신형 — $rewindTo 는 그 메시지부터 지우고, 없는 id 면 전부 지운다', () => {
  const history = [gUser('u1', '하나'), gSay('g1', '답 하나'), gUser('u2', '둘'), gSay('g2', '답 둘')]
  assert.deepEqual(texts([...history, { $rewindTo: 'u2' }, gUser('u3', '셋')]), ['하나', '답 하나', '셋'])
  assert.deepEqual(texts([...history, { $rewindTo: 'none' }, gUser('u3', '셋')]), ['셋'])
})

test('신형 — $patch 는 본문을 고치고, 지우고, 순서를 바꾼다', () => {
  const history = [gUser('u1', '하나'), gSay('g1', '답 하나'), gUser('u2', '둘'), gSay('g2', '답 둘')]
  assert.deepEqual(texts([...history, { $patch: { id: 'g1', content: [{ text: '고친 답' }] } }]), ['하나', '고친 답', '둘', '답 둘'])
  assert.deepEqual(texts([...history, { $patch: { updates: [{ id: 'u2', content: '고친 둘' }], removeIds: ['u1', 'g1'] } }]), ['고친 둘', '답 둘'])
  assert.deepEqual(texts([...history, { $patch: { orderIds: ['u2', 'g1'], removeIds: ['g2'] } }]), ['하나\n\n둘', '답 하나'])
})

test('신형 — $set 은 메타데이터를 고치고, messages 가 있으면 통째로 바꾼다', () => {
  const s = parseGemini(jsonl([HEADER, gUser('u1', '옛말'), { $set: { lastUpdated: 'x', messages: [gUser('u9', '새말')] } }, gSay('g1', '네')]), 'session-a.jsonl')
  assert.deepEqual(s?.messages.map((m) => m.text), ['새말', '네'])
  assert.equal(s?.id, 'cli-session-1')
})

test('사용자가 친 그대로(displayContent)를 쓰고, 도구 결과·끼워 넣은 문맥은 뺀다', () => {
  assert.deepEqual(texts([
    gUser('c1', [{ text: '<session_context>오늘 날짜</session_context>' }]),
    gUser('u1', [{ text: '@a.ts 봐줘' }, { text: '파일 내용 전체' }], { displayContent: '@a.ts 봐줘' }),
    gUser('r1', [{ functionResponse: { id: 't1', response: {} } }]),
    gSay('g1', [{ text: '속생각', thought: true }, { text: '봤' }, { text: '습니다.' }]),
  ]), ['@a.ts 봐줘', '봤습니다.'])
})

test('하위 에이전트 세션은 null', () => {
  assert.equal(parseGemini(jsonl([{ ...HEADER, kind: 'subagent' }, gUser('u1', '맡긴 일'), gSay('g1', '네')]), 'session-a.jsonl'), null)
})

// === 스타일 신호 배선 =======================================================
console.log('\n[styleSignals 배선]')

test('Antigravity — 하위 에이전트를 기다렸다가 다시 한 답도 같은 요청이다', () => {
  const s = parseGemini(transcript([
    ask('나눠서 조사해줘'), answer('맡기겠습니다.', ['invoke_subagent']), toolResult(), answer('기다리는 중입니다.'),
    system('하위 에이전트 완료'), answer('조사 결과를 확인했습니다. 더 볼까요?'),
    ask('고쳐줘'), answer('고칠게요.', ['edit_file']), toolResult(),
  ]), `${UUID}.jsonl`)?.styleSignals
  assert.ok(s)
  assert.equal(s.turns, 2)
  assert.equal(s.agentTurns, 1)
  assert.equal(s.answers, 1, '두 번째 요청은 도구로 끝나 최종 답이 없다')
  assert.equal(s.askEndings, 1)
  assert.equal(s.verifiedAnswers, 1)
})

test('Antigravity — 그림만 보낸 입력은 메시지가 되지 않아도 요청의 경계다', () => {
  const s = parseGemini(transcript([ask('하나'), answer('네.'), ask('', { media: [{}] }), answer('그림을 봤습니다.')]), `${UUID}.jsonl`)
  assert.equal(s?.messageCount.user, 1)
  assert.equal(s?.styleSignals?.turns, 2)
})

test('Gemini CLI — 되감기로 사라진 요청은 세지 않는다', () => {
  const s = parseGemini(jsonl([
    HEADER, gUser('u1', '하나'), gSay('g1', '네.'), gUser('u2', '취소한 말'), gSay('g2', '네.'), { $rewindTo: 'u2' },
    gUser('u3', '조사해줘'), gSay('g3', '', { toolCalls: [{ id: 't', name: 'codebase_investigator', args: {} }] }), gSay('g4', '찾았습니다.'),
  ]), 'session-a.jsonl')?.styleSignals
  assert.equal(s?.turns, 2)
  assert.equal(s?.agentTurns, 1)
  assert.equal(s?.answers, 2)
})

// --- 결과 ------------------------------------------------------------------
console.log(`\n=== ${passed} passed, ${failed} failed ===`)
process.exit(failed > 0 ? 1 : 0)
