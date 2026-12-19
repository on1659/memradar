import { test, expect } from '@playwright/test'
import { fixtureSessions } from './fixtures/fixtureSessions'
import { selectSessionFiles } from '../src/lib/sessionFiles'

test.describe('Dashboard loads', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript((sessions) => {
      ;(window as Window & { __MEMRADAR_SESSIONS__?: unknown }).__MEMRADAR_SESSIONS__ = sessions
    }, fixtureSessions)
    await page.goto('/#dashboard', { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: /Memradar/i })).toBeVisible()
  })

  test('shows Memradar title', async ({ page }) => {
    await expect(page.getByRole('heading', { name: /Memradar/i })).toBeVisible()
  })

  test('displays stat cards', async ({ page }) => {
    await expect(page.locator('.dashboard-stats-grid .dashboard-card')).toHaveCount(4)
  })

  test('total messages count is non-zero', async ({ page }) => {
    const firstCardValue = page.locator('.count-up').first()
    const text = await firstCardValue.textContent()
    const count = parseInt(text?.replace(/,/g, '') || '0', 10)
    expect(count).toBeGreaterThan(0)
  })

  test('heatmap renders activity cells', async ({ page }) => {
    await expect(page.locator('.heatmap-cell').first()).toBeVisible()
    const cellCount = await page.locator('.heatmap-cell').count()
    expect(cellCount).toBeGreaterThan(1)
  })

  test('hour chart renders 24 bars', async ({ page }) => {
    await expect(page.locator('.h-36 > div')).toHaveCount(24)
  })

  test('code report CTA opens and closes', async ({ page }) => {
    await page.getByRole('button', { name: /Code Report|코드 리포트/i }).click()
    await expect(page.getByRole('heading', { name: /Memradar/i })).toHaveCount(0)
    await page.locator('.relative.w-full.h-screen.overflow-hidden').focus()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('heading', { name: /Memradar/i })).toBeVisible()
  })

  test('session list renders with search bar', async ({ page }) => {
    await expect(page.locator('input[type="text"]').first()).toBeVisible()
  })

  test('session search filters results', async ({ page }) => {
    const searchInput = page.locator('input[type="text"]').first()
    const sessionsBefore = await page.locator('.divide-y.divide-border > button').count()

    await searchInput.fill('budget')

    const sessionsAfter = await page.locator('.divide-y.divide-border > button').count()
    expect(sessionsAfter).toBeLessThan(sessionsBefore)
  })

  test('word cloud tab switching works', async ({ page }) => {
    const wordCloudCard = page.locator('.dashboard-card').filter({ hasText: '자주 쓴 단어' })
    const aiTab = wordCloudCard.locator('button').nth(1)
    await aiTab.click()
    await expect(aiTab).toHaveClass(/bg-accent/)
  })

  test('story of the day card shows collecting empty state on sparse fixtures', async ({ page }) => {
    // W2: 토큰 피크일 카드(고정 토글)가 그날 이야기 카드로 대체됨 — 픽스처는 활동 2일이라 빈상태
    const storyCard = page.locator('.dashboard-stats-grid .dashboard-card').nth(3)
    await expect(storyCard).toContainText(/그날 이야기|Story of the Day/)
    await expect(storyCard).toContainText(/이야기를 모으는 중|Collecting your story/)
  })

  test('token cost tooltip appears on hover', async ({ page }) => {
    const tokenCard = page.locator('.dashboard-stats-grid .dashboard-card').nth(1)
    await tokenCard.hover()
    await expect(tokenCard.locator('text=$')).toBeVisible()
  })

  test('clicking session navigates to session view', async ({ page }) => {
    await page.locator('.divide-y.divide-border > button').filter({ hasText: 'Strict harness smoke test' }).click()
    await expect(page.getByRole('heading', { name: /Memradar/i })).toHaveCount(0)
    await expect(page.getByRole('heading', { name: /Strict harness smoke test for dashboard flows/i })).toBeVisible()
  })

  test('browser back button returns to dashboard', async ({ page }) => {
    await page.locator('.divide-y.divide-border > button').filter({ hasText: 'Strict harness smoke test' }).click()
    await page.goBack()
    await expect(page.getByRole('heading', { name: /Memradar/i })).toBeVisible()
  })

  test('tools used in analytics section', async ({ page }) => {
    // Verify the analytics grid renders model chart
    await expect(page.locator('.dashboard-card').filter({ hasText: '사용한 모델' })).toBeVisible()
  })

  test('mobile viewport still shows heading and sessions', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: /Memradar/i })).toBeVisible()
    await expect(page.locator('.divide-y.divide-border > button').first()).toBeVisible()
  })

  test('replay opens from session and responds to controls', async ({ page }) => {
    await page.locator('.divide-y.divide-border > button').filter({ hasText: 'Strict harness smoke test' }).click()
    await page.locator('[data-replay-open]').click()
    await expect(page.locator('[data-replay-root]')).toBeVisible()
    await expect(page.locator('[data-replay-counter]')).toBeVisible()
    await expect(page.locator('[data-replay-time]')).toBeVisible()

    // Speed toggle
    await page.locator('[data-replay-speed="2"]').click()
    await expect(page.locator('[data-replay-speed="2"]')).toHaveClass(/text-accent/)

    // Pause, then step forward
    await page.locator('[data-replay-play]').click()
    await page.locator('[data-replay-next]').click()

    // Esc returns to session view
    await page.keyboard.press('Escape')
    await expect(page.locator('[data-replay-root]')).toHaveCount(0)
    await expect(page.locator('[data-replay-open]')).toBeVisible()
  })
})

// Hook Activity card (docs/goal/hooks-analytics.md D5/D8) — 카드 렌더 + __MEMRADAR_HOOKS__
// 소비 경로 회귀 가드(정적 임베드에서 dead-global 로 죽는 것을 막는다) + empty-state.
test.describe('Hook Activity card', () => {
  // buildHookStats 는 source==='claude' 세션만 집계한다 — 픽스처에 source 를 부여
  const claudeSessions = fixtureSessions.map((s) => ({
    ...s,
    source: (s.model && s.model.startsWith('gpt') ? 'codex' : 'claude') as 'claude' | 'codex',
  }))

  const hookSummary = {
    firstSeen: '2026-04-01T09:00:00.000Z',
    lastSeen: '2026-04-02T10:00:00.000Z',
    rows: [
      {
        hookName: 'PreToolUse:Edit', hookEvent: 'PreToolUse', commandKey: 'abcd1234',
        counts: { success: 5, denied: 2, blockingError: 0, nonBlockingError: 0, cancelled: 0, timedOut: 0, summaryOnly: 0 },
        durationMsSum: 600, durationMsCount: 5, lastSeen: '2026-04-02T10:00:00.000Z',
        hasSystemMessage: false, additionalContextCount: 0, encodingDamaged: false,
      },
      {
        hookName: 'Stop', hookEvent: 'Stop', commandKey: 'ef567890',
        counts: { success: 3, denied: 0, blockingError: 0, nonBlockingError: 1, cancelled: 0, timedOut: 0, summaryOnly: 0 },
        durationMsSum: 1200, durationMsCount: 4, lastSeen: '2026-04-01T09:30:00.000Z',
        hasSystemMessage: true, additionalContextCount: 0, encodingDamaged: false,
      },
    ],
  }
  const sessionsWithHooks = claudeSessions.map((s, i) => (i === 0 ? { ...s, hookSummary } : s))

  const hooksConfig = [
    { event: 'PreToolUse', matcher: 'Edit', sourceLabel: '프로젝트', observed: true, confidence: 'command' as const, commandKey: 'abcd1234' },
    { event: 'Stop', matcher: null, sourceLabel: '프로젝트', observed: true, confidence: 'event' as const, commandKey: 'ef567890' },
    { event: 'Notification', matcher: null, sourceLabel: '유저 설정', observed: false, confidence: null, commandKey: '11112222' },
  ]

  async function inject(page: import('@playwright/test').Page, sessions: unknown, hooks?: unknown) {
    await page.addInitScript((data) => {
      const w = window as Window & { __MEMRADAR_SESSIONS__?: unknown; __MEMRADAR_HOOKS__?: unknown }
      w.__MEMRADAR_SESSIONS__ = data.sessions
      if (data.hooks) w.__MEMRADAR_HOOKS__ = data.hooks
    }, { sessions, hooks })
    await page.goto('/#dashboard', { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: /Memradar/i })).toBeVisible()
  }

  test('renders card with observed/blocked/failed chips and hook rows', async ({ page }) => {
    await inject(page, sessionsWithHooks, hooksConfig)
    const card = page.locator('.dashboard-analytics-card-hooks')
    await expect(card).toBeVisible()
    await expect(card).toContainText(/훅 활동|Hook Activity/)
    await expect(card).toContainText(/관측 11|Observed 11/)
    await expect(card).toContainText(/차단 2|Blocked 2/)
    await expect(card).toContainText(/실패 1|Failed 1/)
    await expect(card).toContainText('PreToolUse:Edit')
    await expect(card).toContainText('Stop')
  })

  test('consumes window.__MEMRADAR_HOOKS__ — pill opens Escape-closable popover', async ({ page }) => {
    await inject(page, sessionsWithHooks, hooksConfig)
    const pill = page.locator('[data-hooks-pill]')
    await expect(pill).toContainText(/설정 3개 · 관측 2개|3 configured · 2 observed/)
    await pill.click()
    const popover = page.locator('[data-hooks-popover]')
    await expect(popover).toBeVisible()
    await expect(popover).toContainText(/설정된 훅|Configured hooks/)
    await expect(popover).toContainText('Notification')
    await expect(popover).toContainText(/기록된 실행 없음|no recorded run/)
    await page.keyboard.press('Escape')
    await expect(popover).toHaveCount(0)
  })

  test('configured-but-unobserved empty state when no executions recorded', async ({ page }) => {
    await inject(page, claudeSessions, hooksConfig) // 세션에 hookSummary 없음
    const card = page.locator('.dashboard-analytics-card-hooks')
    await expect(card).toBeVisible()
    await expect(card).toContainText(/설정된 훅은 있지만 기록된 실행이 아직 없어요|Hooks are configured, but no executions have been recorded yet/)
    await expect(page.locator('[data-hooks-pill]')).toBeVisible()
  })

  test('version tolerance — no __MEMRADAR_HOOKS__ renders card without pill or error', async ({ page }) => {
    // 구버전 산출물: 훅 전역 부재 + /api/hooks 없음 → 크래시 없이 카드만, 핀 없음
    await page.route('**/api/hooks', (route) => route.fulfill({ status: 404, body: '' }))
    await inject(page, claudeSessions, undefined)
    const card = page.locator('.dashboard-analytics-card-hooks')
    await expect(card).toBeVisible()
    await expect(page.locator('[data-hooks-pill]')).toHaveCount(0)
  })
})

test.describe('npm 다운로드 집계 줄', () => {
  const claudeSessions = fixtureSessions.map((s) => ({
    ...s,
    source: (s.model && s.model.startsWith('gpt') ? 'codex' : 'claude') as 'claude' | 'codex',
  }))

  async function inject(page: import('@playwright/test').Page, npm: unknown) {
    await page.addInitScript((data) => {
      const w = window as Window & { __MEMRADAR_SESSIONS__?: unknown; __MEMRADAR_NPM__?: unknown }
      w.__MEMRADAR_SESSIONS__ = data.sessions
      // undefined 를 넣으면 "키 부재"가 아니라 "값이 undefined 인 키"가 되어
      // 서버 폴백 분기를 못 타므로, 부재 케이스는 아예 대입하지 않는다.
      if (data.npm !== undefined) w.__MEMRADAR_NPM__ = data.npm
    }, { sessions: claudeSessions, npm })
    await page.goto('/#dashboard', { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: /Memradar/i })).toBeVisible()
  }

  test('집계가 있으면 상단바에 횟수 + 도움말 툴팁이 나온다', async ({ page }) => {
    await inject(page, { total: 8346, since: '2026-04-01', until: '2026-08-24' })
    // 천 단위 구분자 — 8346 이 아니라 8,346 으로 읽혀야 한다
    await expect(page.getByText(/8,346번 불려나왔어요|summoned 8,346 times/)).toBeVisible()
    // 툴팁 본문은 hover 전에도 DOM 에 있으나 opacity 0 — "전송되지 않는다"는
    // 문구가 실제로 실려 있는지가 이 기능의 핵심 약속이라 존재를 확인한다.
    await expect(
      page.getByText(/어디로도 전송되지 않습니다|ever leaves your machine/)
    ).toBeAttached()
    // 다운로드 ≠ 사용자 수라는 단서도 반드시 함께 실린다 (수치 과대 해석 방지).
    await expect(
      page.getByText(/실제 사용자 수보다는 커요|counts downloads, not people/)
    ).toBeAttached()
  })

  test('집계가 null 이면 줄 자체를 숨긴다 (0 으로 폴백하지 않는다)', async ({ page }) => {
    // --no-update-check / 조회 실패 경로. "0번 불려나왔어요"는 사실과 다른 말이다.
    await inject(page, null)
    await expect(page.getByText(/불려나왔어요|summoned/)).toHaveCount(0)
    await expect(page.getByText(/0번 불려나왔어요|summoned 0 times/)).toHaveCount(0)
  })

  // 사용자가 HTML 을 열면 대시보드가 아니라 코드 리포트(wrapped)로 먼저 떨어진다.
  // 상단바가 없는 화면이라 한때 여기서만 집계 줄이 안 보였다 — 그 회귀를 막는다.
  test('대시보드 밖(코드 리포트 화면)에서도 보인다', async ({ page }) => {
    await page.addInitScript((data) => {
      const w = window as Window & { __MEMRADAR_SESSIONS__?: unknown; __MEMRADAR_NPM__?: unknown }
      w.__MEMRADAR_SESSIONS__ = data.sessions
      w.__MEMRADAR_NPM__ = data.npm
    }, { sessions: claudeSessions, npm: { total: 8346, since: '2026-04-01', until: '2026-08-24' } })
    await page.goto('/#wrapped', { waitUntil: 'domcontentloaded' })
    await expect(page.getByText(/8,346번 불려나왔어요|summoned 8,346 times/)).toBeVisible()
  })

  test('버전 톨러런스 — 전역도 /api/npm-stats 도 없으면 조용히 생략', async ({ page }) => {
    await page.route('**/api/npm-stats', (route) => route.fulfill({ status: 404, body: '' }))
    await inject(page, undefined)
    await expect(page.getByRole('heading', { name: /Memradar/i })).toBeVisible()
    await expect(page.getByText(/불려나왔어요|summoned/)).toHaveCount(0)
  })
})

// 모델 귀속 — docs/goal/model-attribution-per-message.md ⑧
// 세션 모델 구성 배지: "여기서부터 바뀜" 마커가 아니라 "이 대화가 어떤 모델을 얼마나 썼는가"를
// 토큰·비용 배지와 같은 패턴(압축 값 + hover 내역)으로 적는다.
test.describe('Session model composition badge', () => {
  const mixedSession = {
    id: 'sess-mixed',
    fileName: 'mixed.jsonl',
    source: 'claude' as const,
    startTime: '2026-04-05T14:00:00.000Z',
    endTime: '2026-04-05T14:10:00.000Z',
    totalTokens: { input: 100, output: 200, cachedInput: 0, cacheWriteInput: 0 },
    messageCount: { user: 1, assistant: 2 },
    model: 'claude-sonnet-4',
    modelResponses: { 'claude-sonnet-4': 4, 'claude-opus-4-1': 2 },
    messages: [
      { role: 'user' as const, text: '이거 고쳐줘', timestamp: '2026-04-05T14:00:00.000Z', toolUses: [] },
      {
        role: 'assistant' as const,
        // 실측 원문 그대로 — 타임존·리셋 시각이 들어 있다. 이 문자열이 픽스처에 실재해야
        // 아래 '원문 미노출' 단언이 빈 단언이 아니게 된다: 트랜스크립트에는 남되
        // 배지 툴팁(정규화 분류)에는 절대 나오면 안 되는 값.
        text: "You've hit your session limit · resets 4:20am (Asia/Seoul)",
        timestamp: '2026-04-05T14:01:00.000Z',
        toolUses: [],
        model: 'claude-sonnet-4',
      },
      {
        role: 'assistant' as const,
        text: '다른 모델이 이어서 답합니다',
        timestamp: '2026-04-05T14:02:00.000Z',
        toolUses: [],
        model: 'claude-opus-4-1',
        models: ['claude-opus-4-1', 'claude-sonnet-4'],
      },
    ],
  }

  test.beforeEach(async ({ page }) => {
    await page.addInitScript((sessions) => {
      ;(window as Window & { __MEMRADAR_SESSIONS__?: unknown }).__MEMRADAR_SESSIONS__ = sessions
    }, [mixedSession])
    await page.goto('/#dashboard', { waitUntil: 'domcontentloaded' })
  })

  test('세션 목록 배지가 쓴 모델을 모두 나열한다 (단일 모델처럼 보이지 않는다)', async ({ page }) => {
    const badge = page.locator('span[class*="group/model"]').first()
    await expect(badge).toBeVisible()
    await expect(badge).toContainText('Sonnet 4')
    await expect(badge).toContainText('Opus 4.1')
  })

  test('hover 내역에 모델별 응답 수·비중·전환 사유가 나온다 (원문 미노출)', async ({ page }) => {
    const badge = page.locator('span[class*="group/model"]').first()
    const tip = badge.locator('span').first()
    await expect(tip).toContainText('4 응답')
    await expect(tip).toContainText('2 응답')
    await expect(tip).toContainText('모델 2종')
    await expect(tip).toContainText('전환 사유')
    // 정규화된 분류만 — 타임존이 든 원문이 산출물에 새면 안 된다
    await expect(tip).not.toContainText('Asia/Seoul')
  })

  test('메시지 사이에 전환 마커를 넣지 않는다', async ({ page }) => {
    await page.locator('span[class*="group/model"]').first().click({ force: true }).catch(() => {})
    await expect(page.getByText(/여기부터|여기서부터/)).toHaveCount(0)
  })
})

// Gemini 소스 — Antigravity(앱·CLI)와 Gemini CLI 를 'gemini' 하나로 묶는다
test.describe('Gemini source', () => {
  const ID = '00000000-0000-4000-8000-000000000001'
  const makeSession = (source: 'claude' | 'codex' | 'gemini', model: string, extra: Record<string, unknown> = {}) => ({
    id: `sess-${source}`,
    fileName: `sess-${source}.jsonl`,
    source,
    startTime: '2026-04-05T14:00:00.000Z',
    endTime: '2026-04-05T14:10:00.000Z',
    totalTokens: { input: 1_000_000, output: 1_000_000, cachedInput: 0 },
    messageCount: { user: 1, assistant: 1 },
    model,
    modelResponses: { [model]: 1 },
    messages: [
      { role: 'user' as const, text: `${source} 세션 질문`, timestamp: '2026-04-05T14:00:00.000Z', toolUses: [] },
      { role: 'assistant' as const, text: '답변', timestamp: '2026-04-05T14:01:00.000Z', toolUses: [], model, tokens: { input: 1_000_000, output: 1_000_000 } },
    ],
    ...extra,
  })

  async function open(page: import('@playwright/test').Page, sessions: unknown[]) {
    await page.addInitScript((value) => {
      ;(window as Window & { __MEMRADAR_SESSIONS__?: unknown }).__MEMRADAR_SESSIONS__ = value as never
    }, sessions)
    await page.goto('/#dashboard', { waitUntil: 'domcontentloaded' })
  }

  test('필터 칩·배지·토큰 토글·비용·이어하기 명령이 Gemini 로 보인다', async ({ page }) => {
    await open(page, [
      makeSession('claude', 'claude-sonnet-5-5'),
      makeSession('codex', 'gpt-5.2'),
      makeSession('gemini', 'gemini-4-neon-high', { geminiClient: 'antigravity-cli' }),
    ])

    const tokenCard = page.locator('.dashboard-card-token')
    await tokenCard.getByRole('button', { name: 'Gemini', exact: true }).click()
    await expect(tokenCard.locator('.dashboard-token-source')).toHaveText('Gemini')
    await expect(tokenCard).toContainText('Claude + Codex + Gemini')
    await expect(tokenCard).toContainText('$18.00')

    const rows = page.locator('.divide-y.divide-border > button')
    await expect(rows).toHaveCount(3)
    await page.getByRole('button', { name: 'Gemini 1', exact: true }).click()
    await expect(rows).toHaveCount(1)
    await expect(rows.first().getByText('Gemini', { exact: true })).toBeVisible()
    await expect(rows.first()).not.toContainText('Codex')

    await rows.first().click()
    await expect(page.getByText('agy --resume sess-gemini')).toBeVisible()
  })

  test('Antigravity 앱 대화에는 이어하기 명령이 없다', async ({ page }) => {
    await open(page, [makeSession('gemini', 'gemini-4-neon-high', { geminiClient: 'antigravity' })])
    await page.locator('.divide-y.divide-border > button').first().click()
    await expect(page.getByText('세션 ID')).toBeVisible()
    await expect(page.getByText('대화를 이어갈 수 있습니다')).toHaveCount(0)
  })

  test('모바일 폭에서 소스 칩과 토글이 화면을 넘치지 않는다', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 })
    await open(page, [makeSession('claude', 'claude-sonnet-5-5'), makeSession('codex', 'gpt-5.2'), makeSession('gemini', 'gemini-4-neon-high')])
    for (const target of [page.locator('.dashboard-token-switch'), page.getByRole('button', { name: 'Gemini 1', exact: true })]) {
      const box = await target.boundingBox()
      const card = await target.locator('xpath=ancestor::div[contains(concat(" ", @class, " "), " dashboard-card ")][1]').boundingBox()
      expect(box && card && box.x >= card.x && box.x + box.width <= card.x + card.width).toBe(true)
    }
  })

  test('업로드 파일 선별 — .gemini 에서는 대화 기록만 고른다', () => {
    const pick = (paths: string[]) =>
      selectSessionFiles(paths.map((relativePath) => ({ file: { name: relativePath.split('/').pop()! }, relativePath }))).map((c) => c.relativePath)
    const logs = (root: string) => `.gemini/${root}/brain/${ID}/.system_generated/logs`

    const wanted = [
      `${logs('antigravity')}/transcript_full.jsonl`,
      `${logs('antigravity-cli')}/transcript.jsonl`,
      '.gemini/tmp/my-project/chats/session-a.jsonl',
      '.gemini/tmp/my-project/chats/session-b.json',
    ]
    expect(pick([
      ...wanted,
      `${logs('antigravity')}/transcript.jsonl`, // full 이 같은 폴더에 있다
      `${logs('antigravity')}/chunks/transcript/00000001.jsonl`,
      `.gemini/antigravity/brain/${ID}/notes.jsonl`,
      '.gemini/tmp/my-project/chats/session-a.json', // 같은 이름의 jsonl 이 있다
      '.gemini/tmp/my-project/logs.json',
      '.gemini/oauth_creds.json',
      '.gemini/settings.json',
      '.gemini/config/history.jsonl',
    ]).sort()).toEqual([...wanted].sort())

    // 하위 폴더만 골라도 같은 규칙
    expect(pick([`antigravity-cli/brain/${ID}/.system_generated/logs/transcript_full.jsonl`, `antigravity-cli/brain/${ID}/other.jsonl`])).toHaveLength(1)
    // 낱개 파일 — .json 은 session-*.json 만
    expect(pick(['rollout.jsonl', 'session-x.json', 'package.json'])).toEqual(['rollout.jsonl', 'session-x.json'])
    // Claude·Codex 규칙은 그대로
    expect(pick([
      '.claude/projects/p/a.jsonl', '.claude/projects/p/subagents/b.jsonl', '.claude/history.jsonl',
      '.codex/sessions/2026/c.jsonl', '.codex/history.jsonl',
    ])).toEqual(['.claude/projects/p/a.jsonl', '.codex/sessions/2026/c.jsonl'])
  })
})
