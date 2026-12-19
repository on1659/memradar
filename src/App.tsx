import { useState, useCallback, useEffect, useRef } from 'react'
import { DropZone } from './components/DropZone'
import { Dashboard, type DashboardFilters } from './components/Dashboard'
import { SessionView } from './components/SessionView'
import { SearchView } from './components/search/SearchView'
import { WrappedView } from './components/wrapped/WrappedView'
import { PersonaQuizView } from './components/PersonaQuizView'
import { ReplayView } from './components/replay/ReplayView'
import { useTheme } from './components/theme'
import { detectAndParse } from './providers'
import { useI18n } from './i18n'
import { SYSTEM_ICONS } from './icons'
import type { Session, HookConfigPublicEntry, NpmDownloadStats } from './types'

declare global {
  interface Window {
    __MEMRADAR_SESSIONS__?: Session[]
    __MEMRADAR_SKILLS__?: Record<string, string>
    /**
     * 정적 임베드 훅 설정 인벤토리 (cli/index.mjs 주입). 서버/업로드 모드에는
     * 없다 — Dashboard 훅 카드가 이 전역을 소비하거나(정적) `/api/hooks`
     * 로 폴백한다(서버). 소비자 없이 죽지 않게 카드에서 실제로 읽는다.
     */
    __MEMRADAR_HOOKS__?: HookConfigPublicEntry[]
    /**
     * 정적 임베드 npm 다운로드 집계 (cli/index.mjs 주입). 조회 실패·
     * `--no-update-check` 시 `null`, 업로드(웹) 모드에는 아예 없다 —
     * MemradarTopBar 가 `useNpmDownloads()` 로 소비하며 셋 다 no-data 로 관용 처리.
     */
    __MEMRADAR_NPM__?: NpmDownloadStats | null
  }
}

type View =
  | { type: 'loading' }
  | { type: 'drop' }
  | { type: 'dashboard' }
  | { type: 'session'; session: Session; highlightMessageIndex?: number; sessionIndex?: number }
  | { type: 'replay'; session: Session }
  | { type: 'search' }
  | { type: 'wrapped' }
  | { type: 'personality' }
  | { type: 'persona' }

function viewFromHash(hash: string, sessions: Session[]): View | null {
  if (!hash || hash === '#') return null

  const rawHash = hash.slice(1)
  if (rawHash === 'dashboard') return { type: 'dashboard' }
  if (rawHash === 'search') return { type: 'search' }
  if (rawHash === 'wrapped') return { type: 'wrapped' }
  if (rawHash === 'personality') return { type: 'personality' }
  if (rawHash === 'persona') return { type: 'persona' }

  if (rawHash.startsWith('session/')) {
    const sessionId = decodeURIComponent(rawHash.slice('session/'.length))
    const session = sessions.find((s) => s.id === sessionId)
    return session ? { type: 'session', session } : null
  }

  if (rawHash.startsWith('replay/')) {
    const sessionId = decodeURIComponent(rawHash.slice('replay/'.length))
    const session = sessions.find((s) => s.id === sessionId)
    return session ? { type: 'replay', session } : null
  }

  return null
}

function getInitialDataView(sessions: Session[]): View {
  return viewFromHash(location.hash, sessions) || { type: 'wrapped' }
}

function App() {
  const themeProps = useTheme()
  const { t } = useI18n()
  const [sessions, setSessions] = useState<Session[]>([])
  const [view, setView] = useState<View>({ type: 'loading' })
  const [loadProgress, setLoadProgress] = useState({ loaded: 0, total: 0 })
  const [dashboardFilters, setDashboardFilters] = useState<DashboardFilters>({
    sessionFilter: '',
    sessionSourceFilter: 'all',
    sessionSort: 'date',
    dateFrom: '',
    dateTo: '',
    storyDay: '',
  })

  const isServerMode = !window.__MEMRADAR_SESSIONS__

  const loadSessions = useCallback(async (fresh = false) => {
    try {
      const embedded = window.__MEMRADAR_SESSIONS__
      if (embedded && embedded.length > 0) {
        setSessions(embedded)
        setView(getInitialDataView(embedded))
        return
      }

      // 서버 모드 — 한 방에 light parsed 결과를 받는다. 서버는 모든 jsonl 을
      // 한 번 파싱해 messageTextCap=4000 적용한 결과를 메모리에 캐시하므로,
      // 클라이언트는 1500번 fetch 대신 1번으로 끝낸다.
      const url = fresh ? '/api/light-sessions?fresh=1' : '/api/light-sessions'
      // 서버가 세션 파일을 읽는 동안 "몇 개 중 몇 개째" 를 받아 온다 — 세션이 많으면 수십 초가 걸린다.
      // 진행 표시는 없어도 되는 정보라 실패는 조용히 넘긴다.
      const pollProgress = async () => {
        try {
          const progressRes = await fetch('/api/load-progress')
          if (!progressRes.ok) return
          const progress = await progressRes.json()
          if (typeof progress?.loaded === 'number' && typeof progress?.total === 'number') {
            setLoadProgress({ loaded: progress.loaded, total: progress.total })
          }
        } catch {
          /* ignore */
        }
      }
      const progressTimer = window.setInterval(pollProgress, 400)
      let parsed: Session[]
      try {
        const sessionsRequest = fetch(url)
        pollProgress()
        const res = await sessionsRequest
        if (!res.ok) throw new Error('API not available')
        parsed = await res.json()
      } finally {
        window.clearInterval(progressTimer)
      }

      if (parsed.length === 0) {
        setView({ type: 'drop' })
        return
      }

      setLoadProgress({ loaded: parsed.length, total: parsed.length })
      setSessions(parsed)
      setView(getInitialDataView(parsed))
    } catch {
      setView({ type: 'drop' })
    }
  }, [])

  const handleReload = useCallback(async () => {
    setSessions([])
    setLoadProgress({ loaded: 0, total: 0 })
    setView({ type: 'loading' })
    await loadSessions(true)
  }, [loadSessions])

  useEffect(() => {
    loadSessions()
  }, [loadSessions])

  const handleFilesLoaded = useCallback((files: { name: string; content: string }[]) => {
    const parsed: Session[] = []
    for (const file of files) {
      const session = detectAndParse(file.content, file.name)
      if (session) parsed.push(session)
    }
    setSessions((prev) => {
      const existingIds = new Set(prev.map((s) => s.id))
      const newSessions = parsed.filter((s) => !existingIds.has(s.id))
      return [...prev, ...newSessions]
    })
    setView(getInitialDataView(parsed))
  }, [])

  // Navigate with hash routing for browser back button support
  const navigate = useCallback((newView: View, replace = false) => {
    setView(newView)
    const hash = newView.type === 'dashboard' ? ''
      : newView.type === 'session' ? `#session/${newView.session.id}`
      : newView.type === 'replay' ? `#replay/${newView.session.id}`
      : `#${newView.type}`
    const stateSessionId =
      newView.type === 'session' || newView.type === 'replay' ? newView.session.id : undefined
    if (replace) {
      history.replaceState({ viewType: newView.type, sessionId: stateSessionId }, '', hash || location.pathname)
    } else {
      history.pushState({ viewType: newView.type, sessionId: stateSessionId }, '', hash || location.pathname)
    }
  }, [])

  useEffect(() => {
    function handlePopState(e: PopStateEvent) {
      const state = e.state
      const hashView = viewFromHash(location.hash, sessions)
      if (hashView && (!state || !state.viewType)) {
        setView(hashView)
        return
      }
      if (!state || !state.viewType || state.viewType === 'dashboard') {
        setView({ type: 'dashboard' })
      } else if (state.viewType === 'session' && state.sessionId) {
        const session = sessions.find(s => s.id === state.sessionId)
        if (session) setView({ type: 'session', session })
        else setView({ type: 'dashboard' })
      } else if (state.viewType === 'replay' && state.sessionId) {
        const session = sessions.find(s => s.id === state.sessionId)
        if (session) setView({ type: 'replay', session })
        else setView({ type: 'dashboard' })
      } else if (state.viewType === 'search') {
        setView({ type: 'search' })
      } else if (state.viewType === 'wrapped') {
        setView({ type: 'wrapped' })
      } else if (state.viewType === 'personality') {
        setView({ type: 'personality' })
      } else if (state.viewType === 'persona') {
        setView({ type: 'persona' })
      } else {
        setView({ type: 'dashboard' })
      }
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [sessions])

  const savedScrollY = useRef(0)

  const viewRef = useRef(view.type)
  viewRef.current = view.type

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        if (viewRef.current === 'wrapped') return
        e.preventDefault()
        if (sessions.length > 0) {
          setView((prev) => prev.type === 'search' ? { type: 'dashboard' } : { type: 'search' })
        }
      }
      if (e.key === 'Escape' && viewRef.current === 'search') {
        setView({ type: 'dashboard' })
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [sessions.length])

  if (view.type === 'loading') {
    const brandLetters = 'Memradar'.split('')

    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-4">
        <div className="text-3xl font-bold text-text-bright flex items-center gap-2">
          <SYSTEM_ICONS.brandMark className="loading-brand-spark h-8 w-8 text-accent" aria-hidden="true" />
          <span aria-label="Memradar" className="inline-flex">
            {brandLetters.map((letter, index) => (
              <span
                key={`${letter}-${index}`}
                className="loading-brand-letter"
                style={{ animationDelay: `${index * 70}ms` }}
                aria-hidden="true"
              >
                {letter}
              </span>
            ))}
          </span>
        </div>
        <div className="w-64 h-2 bg-border rounded-full overflow-hidden">
          <div
            className="h-full bg-accent rounded-full transition-all duration-300"
            style={{ width: loadProgress.total ? `${(loadProgress.loaded / loadProgress.total) * 100}%` : '10%' }}
          />
        </div>
        <p className="text-sm text-text">
          {loadProgress.total > 0
            ? t('app.loading.progress', { loaded: loadProgress.loaded.toLocaleString(), total: loadProgress.total.toLocaleString() })
            : t('app.loading.searching')}
        </p>
        <div className="loading-status-rotator h-5 text-xs text-text/50">
          <span>{t('app.loading.status.memory')}</span>
          <span>{t('app.loading.status.flow')}</span>
          <span>{t('app.loading.status.wrapped')}</span>
          <span>{t('app.loading.status.privacy')}</span>
        </div>
      </div>
    )
  }

  if (view.type === 'drop' && sessions.length === 0) {
    return <DropZone onFilesLoaded={handleFilesLoaded} />
  }

  if (view.type === 'session') {
    return (
      <SessionView
        session={view.session}
        theme={themeProps.theme}
        onBack={() => navigate({ type: 'dashboard' })}
        onReplay={() => navigate({ type: 'replay', session: view.session })}
        highlightMessageIndex={view.highlightMessageIndex}
        sessionIndex={view.sessionIndex}
        onMount={() => window.scrollTo({ top: 0, behavior: 'instant' })}
      />
    )
  }

  if (view.type === 'replay') {
    return (
      <ReplayView
        session={view.session}
        onBack={() => navigate({ type: 'session', session: view.session })}
      />
    )
  }

  if (view.type === 'wrapped') {
    return (
      <WrappedView
        sessions={sessions}
        onClose={() => navigate({ type: 'dashboard' })}
        onOpenPersonaQuiz={() => navigate({ type: 'persona' })}
      />
    )
  }

  if (view.type === 'persona') {
    return (
      <PersonaQuizView
        sessions={sessions}
        onClose={() => navigate({ type: 'dashboard' })}
      />
    )
  }

  if (view.type === 'personality') {
    return (
      <Dashboard
        sessions={sessions}
        onSelectSession={(session) => navigate({ type: 'session', session })}
        onOpenWrapped={() => navigate({ type: 'wrapped' })}
        onOpenPersonality={() => navigate({ type: 'personality' })}
        onOpenDashboard={() => navigate({ type: 'dashboard' })}
        onOpenPersonaQuiz={() => navigate({ type: 'persona' })}
        sectionMode="personality"
        themeProps={themeProps}
      />
    )
  }

  if (view.type === 'search') {
    return (
      <SearchView
        sessions={sessions}
        onSelectResult={(session, messageIndex) =>
          navigate({ type: 'session', session, highlightMessageIndex: messageIndex })
        }
        onClose={() => navigate({ type: 'dashboard' })}
      />
    )
  }

  return (
    <Dashboard
      sessions={sessions}
      onSelectSession={(session, index) => { savedScrollY.current = window.scrollY; navigate({ type: 'session', session, sessionIndex: index }) }}
      onOpenWrapped={() => navigate({ type: 'wrapped' })}
      onOpenPersonality={() => navigate({ type: 'personality' })}
      onOpenDashboard={() => navigate({ type: 'dashboard' })}
      onOpenPersonaQuiz={() => navigate({ type: 'persona' })}
      onReload={isServerMode ? handleReload : undefined}
      themeProps={themeProps}
      restoreScrollY={savedScrollY.current}
      filters={dashboardFilters}
      onFiltersChange={setDashboardFilters}
    />
  )
}

export default App
