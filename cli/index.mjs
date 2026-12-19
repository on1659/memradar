#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { exec, spawn } from 'node:child_process'
import { maskSecrets } from './lib/secretMask.mjs'
import { createHookCollector } from './lib/hookExtract.mjs'
import { createModelResponseCounter, isAggregatableModel } from './lib/modelAttribution.mjs'
import { createUsageSignalCollector } from './lib/usageSignals.mjs'
import { createStyleSignalCollector } from './lib/styleSignals.mjs'
import { detectGemini, parseGemini, sessionFileNameFromPath } from './lib/geminiParse.mjs'
import { scanHooks, matchHookEntries, buildHookTelemetryRows, toPublicHookEntries, toServerHookEntries } from './lib/hookScan.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'))

if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log(`memradar v${pkg.version}`)
  process.exit(0)
}

async function checkForUpdate() {
  try {
    const res = await fetch('https://registry.npmjs.org/memradar/latest', {
      signal: AbortSignal.timeout(4000),
    })
    if (!res.ok) return null
    const data = await res.json()
    return data.version || null
  } catch {
    return null
  }
}

async function handleUpdate(latest) {
  if (!latest || latest === pkg.version) return

  console.log(`  ── 새 버전 감지: v${pkg.version} → v${latest} — 최신 버전으로 재실행합니다 ──`)
  console.log()

  await new Promise((resolve) => {
    const args = [`memradar@${latest}`, ...process.argv.slice(2)]
    // Child가 또 자기 자신을 자동 업데이트하려 시도하면 npx 캐시 갱신 전까지
    // 무한 재시도가 발생할 수 있어 child에서는 update check를 끈다.
    const child = spawn('npx', ['--yes', ...args], {
      stdio: 'inherit',
      shell: true,
      env: { ...process.env, MEMRADAR_SKIP_UPDATE_CHECK: '1' },
    })
    child.on('close', resolve)
    child.on('error', () => {
      console.log(`  자동 업데이트 실패. npx memradar@latest 로 직접 실행해주세요.`)
      resolve()
    })
  })

  process.exit(0)
}

const noUpdateCheck =
  process.argv.includes('--no-update-check') ||
  process.env.MEMRADAR_SKIP_UPDATE_CHECK === '1'

const updateCheckPromise = noUpdateCheck
  ? Promise.resolve(null)
  : checkForUpdate()

// ─── npm 공개 다운로드 집계 ──────────────────────────────────────────
// 대시보드 상단의 "지금까지 N번 불려나왔어요" 한 줄을 채우는 값.
//
// 프라이버시 계약: 세션·기기·경로 등 로컬 정보를 쿼리·헤더·바디 어디에도
// 싣지 않는 단방향 GET 이다 (checkForUpdate 와 동일한 성격). 나가는 것은
// "memradar 다운로드 수 얼마?" 질문뿐이고 들어오는 것은 숫자 하나다.
// --no-update-check / MEMRADAR_SKIP_UPDATE_CHECK=1 로 업데이트 체크와 함께
// 꺼진다 — 두 호출 모두 npm 을 향하므로 스위치를 하나로 유지한다.

/** memradar 최초 배포(2026-04-13) 직전. 이보다 이른 구간은 npm 이 항상 0 으로 응답한다. */
const NPM_STATS_SINCE = '2026-04-01'
/** api.npmjs.org point API 는 18개월을 넘는 구간을 거부하므로 12개월씩 끊는다. */
const NPM_STATS_CHUNK_MONTHS = 12

const toIsoDay = (date) => date.toISOString().slice(0, 10)

/** [start, end] ISO 날짜 쌍 목록 — 배포일부터 오늘까지를 API 한도 안쪽으로 분할. */
function npmStatChunks(sinceIso, untilIso) {
  const chunks = []
  const until = new Date(`${untilIso}T00:00:00Z`)
  let cursor = new Date(`${sinceIso}T00:00:00Z`)
  while (cursor <= until) {
    const stop = new Date(cursor)
    stop.setUTCMonth(stop.getUTCMonth() + NPM_STATS_CHUNK_MONTHS)
    stop.setUTCDate(stop.getUTCDate() - 1)
    const end = stop > until ? until : stop
    chunks.push([toIsoDay(cursor), toIsoDay(end)])
    cursor = new Date(end)
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return chunks
}

async function fetchNpmDownloads() {
  const until = toIsoDay(new Date())
  try {
    const totals = await Promise.all(
      npmStatChunks(NPM_STATS_SINCE, until).map(async ([start, end]) => {
        const res = await fetch(`https://api.npmjs.org/downloads/point/${start}:${end}/memradar`, {
          signal: AbortSignal.timeout(4000),
        })
        if (!res.ok) throw new Error(`npm stats ${res.status}`)
        const data = await res.json()
        if (typeof data?.downloads !== 'number') throw new Error('npm stats shape')
        return data.downloads
      })
    )
    // 한 조각이라도 실패하면 부분합을 내보내지 않는다 — 틀린 수보다 없는 편이 낫다.
    return { total: totals.reduce((sum, n) => sum + n, 0), since: NPM_STATS_SINCE, until }
  } catch {
    return null
  }
}

const npmDownloadsPromise = noUpdateCheck
  ? Promise.resolve(null)
  : fetchNpmDownloads()

const distDir = path.join(__dirname, '..', 'dist')
const shouldOpenBrowser = process.env.MEMRADAR_NO_OPEN !== '1'
const DEFAULT_PORT = parseInt(process.env.MEMRADAR_PORT || '3939', 10)

// --host <value> 또는 MEMRADAR_HOST 로 바인딩 인터페이스 변경.
// 기본은 127.0.0.1(localhost) — 의도적으로 loopback 만 노출.
// 0.0.0.0 / LAN IP 지정 시 같은 네트워크의 다른 기기에서 접근 가능.
function parseHostArg(argv) {
  const i = argv.indexOf('--host')
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1]
  return process.env.MEMRADAR_HOST || '127.0.0.1'
}
const SERVER_HOST = parseHostArg(process.argv)

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

function getLanIps() {
  const ifaces = os.networkInterfaces()
  const ips = []
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) ips.push(iface.address)
    }
  }
  return ips
}

// ─── Common utilities ────────────────────────────────────────────────

function getLogRoots() {
  const claudeDir = process.env.MEMRADAR_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects')
  const codexDir = process.env.MEMRADAR_CODEX_DIR || (
    process.env.MEMRADAR_PROJECTS_DIR
      ? ''
      : path.join(os.homedir(), '.codex', 'sessions')
  )
  const geminiDir = process.env.MEMRADAR_GEMINI_DIR || (
    process.env.MEMRADAR_PROJECTS_DIR
      ? ''
      : path.join(os.homedir(), '.gemini')
  )

  return [
    { source: 'claude', dir: claudeDir },
    ...(codexDir ? [{ source: 'codex', dir: codexDir }] : []),
    ...(geminiDir ? [
      { source: 'gemini', geminiClient: 'antigravity', dir: path.join(geminiDir, 'antigravity') },
      { source: 'gemini', geminiClient: 'antigravity-cli', dir: path.join(geminiDir, 'antigravity-cli') },
      { source: 'gemini', geminiClient: 'gemini-cli', dir: path.join(geminiDir, 'tmp') },
    ] : []),
  ].filter((entry) => entry.dir)
}

const SKIP_DIRS = new Set(['subagents', 'node_modules', '.git', '.private', '.cache'])

function parseFrontmatter(text) {
  if (!text.startsWith('---')) return { frontmatter: {}, body: text }
  const end = text.indexOf('\n---', 3)
  if (end === -1) return { frontmatter: {}, body: text }
  const fmText = text.slice(3, end).replace(/^\r?\n/, '')
  const body = text.slice(end + 4).replace(/^\r?\n/, '')
  const fm = {}
  const lines = fmText.split(/\r?\n/)
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!m) { i++; continue }
    const key = m[1]
    let value = m[2]
    if (value === '|' || value === '|-' || value === '>') {
      const collected = []
      i++
      while (i < lines.length && /^\s+/.test(lines[i])) {
        collected.push(lines[i].replace(/^\s+/, ''))
        i++
      }
      fm[key] = collected.join(' ').trim()
      continue
    }
    fm[key] = value.replace(/^["']|["']$/g, '').trim()
    i++
  }
  return { frontmatter: fm, body }
}

function summarizeDescription(raw) {
  if (!raw) return ''
  const flat = raw.replace(/\s+/g, ' ').trim()
  if (flat.length <= 140) return flat
  return flat.slice(0, 137).trimEnd() + '…'
}

function readSkillFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf-8')
  } catch {
    return null
  }
}

function extractCommandDescription(text) {
  const { frontmatter, body } = parseFrontmatter(text)
  if (frontmatter.description) return summarizeDescription(frontmatter.description)
  const firstLine = body.split(/\r?\n/).find((line) => line.trim().length > 0) || ''
  const headingMatch = firstLine.match(/^#+\s*\/?[\w:-]+\s*[-—]\s*(.+)$/)
  if (headingMatch) return summarizeDescription(headingMatch[1])
  const plain = firstLine.replace(/^#+\s*/, '').trim()
  return summarizeDescription(plain)
}

function scanDir(dir, predicate, collect, depth = 0) {
  if (depth > 8) return
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      scanDir(full, predicate, collect, depth + 1)
    } else if (entry.isFile() && predicate(entry.name, full)) {
      collect(full)
    }
  }
}

function scanSkills() {
  const home = os.homedir()
  const descriptions = {}
  const setIfMissing = (name, desc) => {
    if (!name || descriptions[name]) return
    if (!desc) return
    descriptions[name] = desc
  }

  const personalCommandsDir = path.join(home, '.claude', 'commands')
  scanDir(
    personalCommandsDir,
    (name) => name.endsWith('.md') && !name.endsWith('.tmpl.md') && !name.startsWith('_'),
    (full) => {
      const text = readSkillFile(full)
      if (!text) return
      const rel = path.relative(personalCommandsDir, full).replace(/\\/g, '/')
      const name = rel.replace(/\.md$/, '')
      setIfMissing(name, extractCommandDescription(text))
    }
  )

  const personalSkillsDir = path.join(home, '.claude', 'skills')
  scanDir(
    personalSkillsDir,
    (name) => name === 'SKILL.md',
    (full) => {
      const text = readSkillFile(full)
      if (!text) return
      const { frontmatter } = parseFrontmatter(text)
      const name = frontmatter.name || path.basename(path.dirname(full))
      setIfMissing(name, summarizeDescription(frontmatter.description))
    }
  )

  const pluginsManifest = path.join(home, '.claude', 'plugins', 'installed_plugins.json')
  let plugins = {}
  try {
    plugins = JSON.parse(fs.readFileSync(pluginsManifest, 'utf-8')).plugins || {}
  } catch {
    plugins = {}
  }
  for (const [key, entries] of Object.entries(plugins)) {
    const pluginName = key.split('@')[0]
    const entry = Array.isArray(entries) ? entries[entries.length - 1] : null
    const installPath = entry?.installPath
    if (!installPath || !fs.existsSync(installPath)) continue

    const skillsDir = path.join(installPath, 'skills')
    scanDir(
      skillsDir,
      (name) => name === 'SKILL.md',
      (full) => {
        const text = readSkillFile(full)
        if (!text) return
        const { frontmatter } = parseFrontmatter(text)
        const skillName = frontmatter.name || path.basename(path.dirname(full))
        const desc = summarizeDescription(frontmatter.description)
        setIfMissing(`${pluginName}:${skillName}`, desc)
        setIfMissing(skillName, desc)
      }
    )

    const commandsDir = path.join(installPath, 'commands')
    scanDir(
      commandsDir,
      (name) => name.endsWith('.md') && !name.endsWith('.tmpl.md') && !name.startsWith('_'),
      (full) => {
        const text = readSkillFile(full)
        if (!text) return
        const rel = path.relative(commandsDir, full).replace(/\\/g, '/')
        const cmdName = rel.replace(/\.md$/, '')
        const desc = extractCommandDescription(text)
        setIfMissing(`${pluginName}:${cmdName}`, desc)
        setIfMissing(cmdName, desc)
      }
    )
  }

  return descriptions
}

function findJsonlFiles(dir, files = [], depth = 0) {
  if (depth > 12) return files
  try {
    const real = fs.realpathSync(dir)
    if (real !== dir && files._visited?.has(real)) return files
    files._visited ??= new Set()
    files._visited.add(real)

    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) {
        findJsonlFiles(fullPath, files, depth + 1)
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        files.push(fullPath)
      }
    }
  } catch { }
  return files
}

function readDirNames(dir) {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

// brain/ 아래에는 AI 가 만든 다른 .jsonl 도 많아서 대화 기록 자리만 정확히 집는다.
// transcript.jsonl 은 같은 대화의 잘린 판이라 full 이 없을 때만 쓴다.
function findAntigravityFiles(dir) {
  const brainDir = path.join(dir, 'brain')
  return readDirNames(brainDir).flatMap((id) => {
    const logsDir = path.join(brainDir, id, '.system_generated', 'logs')
    const found = ['transcript_full.jsonl', 'transcript.jsonl']
      .map((name) => path.join(logsDir, name))
      .find((filePath) => fs.existsSync(filePath))
    return found ? [found] : []
  })
}

// <프로젝트>/chats/ 바로 아래만 본다 — 그 안의 폴더는 하위 에이전트 세션이다.
function findGeminiCliFiles(dir) {
  return readDirNames(dir).flatMap((project) => {
    const chatsDir = path.join(dir, project, 'chats')
    const names = readDirNames(chatsDir).filter((name) => /^session-.*\.jsonl?$/.test(name))
    // 구형 .json 세션을 이어 쓰면 같은 이름의 .jsonl 로 옮겨 적고 원본도 남는다
    return names
      .filter((name) => !names.includes(`${name}l`))
      .map((name) => path.join(chatsDir, name))
  })
}

/** 로그 루트 하나의 세션 파일 목록 — 프로그램마다 파일을 두는 자리가 다르다 */
function findSessionFiles(root) {
  if (root.geminiClient === 'gemini-cli') return findGeminiCliFiles(root.dir)
  if (root.source === 'gemini') return findAntigravityFiles(root.dir)
  return findJsonlFiles(root.dir)
}

// Antigravity 는 작업 폴더를 로그가 아니라 SQLite 에 적는다. node:sqlite 가 없는 Node(22.5 미만)에서는
// 빈 맵을 내고, 그 세션들은 작업 폴더 없이 보인다.
async function loadAntigravityCwds() {
  const cwds = new Map()
  const dbPaths = logRoots
    .filter((root) => root.source === 'gemini')
    .map((root) => path.join(root.dir, 'conversation_summaries.db'))
    .filter((dbPath) => fs.existsSync(dbPath))
  if (dbPaths.length === 0) return cwds

  // 모듈을 불러올 때 나오는 SQLite 실험 기능 경고만 감춘다
  const emitWarning = process.emitWarning
  process.emitWarning = (warning, ...args) => {
    if (args[0] === 'ExperimentalWarning' && String(warning).includes('SQLite')) return
    emitWarning.call(process, warning, ...args)
  }
  let DatabaseSync
  try {
    ({ DatabaseSync } = await import('node:sqlite'))
  } catch {
    return cwds
  } finally {
    process.emitWarning = emitWarning
  }

  for (const dbPath of dbPaths) {
    let db
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
      for (const row of db.prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries').all()) {
        try {
          cwds.set(row.conversation_id, fileURLToPath(JSON.parse(row.workspace_uris)[0]))
        } catch { }
      }
    } catch { } finally {
      db?.close()
    }
  }
  return cwds
}

/** Gemini 세션의 작업 폴더 — 로그 본문에 없어 파일 자리에서 찾는다 */
function geminiCwd(file, antigravityCwds) {
  if (file.geminiClient !== 'gemini-cli') {
    return antigravityCwds.get(path.basename(sessionFileNameFromPath(file.filePath), '.jsonl')) || ''
  }
  try {
    return fs.readFileSync(path.join(path.dirname(file.filePath), '..', '.project_root'), 'utf-8').trim()
  } catch {
    return ''
  }
}

// exec() 로 띄운 런처는 부모가 곧바로 process.exit() 하면 실행 전에 죽는다 (win32 확인).
// 정적 모드는 열자마자 종료하므로 반드시 이 Promise 를 await 해야 한다.
function openBrowser(url) {
  const cmd = process.platform === 'win32'
    ? `start "" "${url}"`
    : process.platform === 'darwin'
      ? `open "${url}"`
      : `xdg-open "${url}"`
  return new Promise((resolve) => {
    exec(cmd, () => resolve())
  })
}

// ─── Dist check ──────────────────────────────────────────────────────

if (!fs.existsSync(distDir)) {
  console.error('dist/ folder not found. Run `npm run build` first.')
  process.exit(1)
}

const logRoots = getLogRoots()

// 정적 HTML 한 장에 담기엔 큰 로그의 기준 (합계 바이트)
const STATIC_MAX_BYTES = 100 * 1024 * 1024

/** Gemini 는 세 자리 중 이 기기에 있는 것만 보여 준다 */
function printLogRoots() {
  for (const root of logRoots) {
    if (root.source === 'gemini' && !fs.existsSync(root.dir)) continue
    console.log(`    - ${root.source}: ${root.dir}`)
  }
}

function totalLogBytes() {
  let total = 0
  for (const root of logRoots) {
    for (const filePath of findSessionFiles(root)) {
      try {
        total += fs.statSync(filePath).size
      } catch { }
    }
  }
  return total
}

// 모드 결정. 기본은 정적 HTML 이지만 로그가 크면 서버 모드로 자동 전환한다 —
// 예전에는 여기서 종료하고 플래그를 붙여 다시 실행하라고 안내했는데, 그러면 로그가 쌓인
// 사용자에게 `npx memradar` 가 "실행이 안 되는" 명령이 된다.
// 정적 출력을 명시한 경우(--force-static, MEMRADAR_OUTPUT_HTML)는 전환하지 않는다.
const wantsStatic = process.argv.includes('--force-static') || !!process.env.MEMRADAR_OUTPUT_HTML
const autoServer = !process.argv.includes('--server') && !wantsStatic && totalLogBytes() >= STATIC_MAX_BYTES
const isStaticMode = !process.argv.includes('--server') && !autoServer

// ─── Parser functions (shared by server and static modes) ────────────

function extractText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((block) => block.type === 'text' && block.text).map((block) => block.text).join('\n')
}

function extractToolUses(content) {
  if (typeof content === 'string' || !Array.isArray(content)) return []
  return content.filter((block) => block.type === 'tool_use' && block.name).map((block) => block.name)
}

function applyTextCap(messages, cap) {
  if (!cap) return
  for (const m of messages) {
    if (typeof m.text === 'string' && m.text.length > cap) {
      m.text = m.text.slice(0, cap) + '\n\n…[잘림 — 세션 클릭 시 전체 보기]'
    }
  }
}

function parseClaudeJsonl(text, fileName, options = {}) {
  const lines = text.trim().split('\n')
  const rawMessages = []
  let sessionId = ''
  let cwd = ''
  let version = ''
  let model = ''
  // 훅 텔레메트리 수집 — src/parser.ts 와 동일 위치(role-drop 가드 직전) 배선.
  // light 경로는 페이로드-프리 summary 만 계산한다 (includeDetail 없음).
  const hookCollector = createHookCollector()
  // 모델 귀속은 **응답** 단위 — 병합 이전 raw 라인 루프에서. src/parser.ts 와 동일 수집기.
  const modelCounter = createModelResponseCounter()
  // 사용 습관 신호 — src/parser.ts 와 동일 수집기·동일 위치.
  const usageCollector = createUsageSignalCollector()
  // AI 협업 스타일 신호 — src/parser.ts 와 동일 수집기·동일 위치.
  const styleCollector = createStyleSignalCollector('claude')
  // usage 는 requestId 당 한 번만 센다 (라인마다 같은 값이 반복된다) — src/parser.ts 와 동일.
  const countedUsage = new Set()

  for (const line of lines) {
    try {
      const raw = JSON.parse(line)
      if (raw.type === 'file-history-snapshot') continue
      if (raw.isMeta || raw.isSidechain) continue
      // 서브에이전트(sidechain) 훅은 위에서 제외됨 — 훅 집계는 부모 세션 것만
      // 다룬다(파서가 sidechain 을 전량 제외하는 것과 일관, 의도적). src/parser.ts 와 동일.
      hookCollector.collect(raw)
      usageCollector.collect(raw)
      styleCollector.collect(raw)
      if (!raw.message?.role) continue

      const textContent = extractText(raw.message.content)
      const toolUses = extractToolUses(raw.message.content)
      if (!textContent.trim() && toolUses.length === 0) continue

      if (!sessionId && raw.sessionId) sessionId = raw.sessionId
      if (!cwd && raw.cwd) cwd = raw.cwd
      if (!version && raw.version) version = raw.version
      if (!model && raw.message.model) model = raw.message.model
      // requestId 로 같은 응답의 추가 라인을 접는다. `<synthetic>` 은 술어가 배제.
      if (raw.message.role === 'assistant') modelCounter.add(raw.message.model, raw.requestId)

      let usage = raw.message.usage
      if (usage && raw.requestId) {
        if (countedUsage.has(raw.requestId)) usage = undefined
        else countedUsage.add(raw.requestId)
      }
      rawMessages.push({
        role: raw.message.role,
        text: textContent,
        timestamp: raw.timestamp || '',
        model: raw.message.model,
        tokens: usage
          ? {
              input: usage.input_tokens || 0,
              output: usage.output_tokens || 0,
              // 읽기·쓰기를 나눠 담는다 — 합치면 캐시 쓰기가 읽기 단가로 계산된다 (src/parser.ts 와 동일 계약)
              cachedInput: usage.cache_read_input_tokens || 0,
              cacheWriteInput: usage.cache_creation_input_tokens || 0,
            }
          : undefined,
        toolUses,
      })
    } catch { }
  }

  if (rawMessages.length === 0) return null

  const merged = []
  // merged 와 같은 인덱스 — 블록별 등장 순 distinct 모델 누산기 (src/parser.ts 와 동일 규칙)
  const blockModels = []
  for (const message of rawMessages) {
    const previous = merged[merged.length - 1]
    if (previous && previous.role === message.role) {
      previous.text += '\n\n' + message.text
      previous.timestamp = previous.timestamp || message.timestamp
      if (message.tokens) {
        if (previous.tokens) {
          previous.tokens.input += message.tokens.input
          previous.tokens.output += message.tokens.output
          previous.tokens.cachedInput = (previous.tokens.cachedInput || 0) + (message.tokens.cachedInput || 0)
          previous.tokens.cacheWriteInput = (previous.tokens.cacheWriteInput || 0) + (message.tokens.cacheWriteInput || 0)
        } else {
          previous.tokens = { ...message.tokens }
        }
      }
      previous.toolUses = [...previous.toolUses, ...message.toolUses]
      if (!previous.model && message.model) previous.model = message.model
      // 블록 내부 모델 전환 보존 — src/parser.ts 와 동일 규칙
      const bm = blockModels[blockModels.length - 1]
      if (isAggregatableModel(message.model) && !bm.includes(message.model)) bm.push(message.model)
    } else {
      merged.push({
        ...message,
        tokens: message.tokens ? { ...message.tokens } : undefined,
        toolUses: [...message.toolUses],
      })
      blockModels.push(isAggregatableModel(message.model) ? [message.model] : [])
    }
  }

  // 2종 이상인 블록에만 models 방출 — src/parser.ts 와 동일
  for (let i = 0; i < merged.length; i++) {
    if (blockModels[i].length >= 2) merged[i].models = blockModels[i]
  }

  applyTextCap(merged, options.messageTextCap)

  const totalTokens = merged.reduce((accumulator, message) => ({
    input: accumulator.input + (message.tokens?.input || 0),
    output: accumulator.output + (message.tokens?.output || 0),
    cachedInput: (accumulator.cachedInput || 0) + (message.tokens?.cachedInput || 0),
    cacheWriteInput: (accumulator.cacheWriteInput || 0) + (message.tokens?.cacheWriteInput || 0),
  }), { input: 0, output: 0, cachedInput: 0, cacheWriteInput: 0 })

  const { summary: hookSummary } = hookCollector.finalize()
  const modelResponses = modelCounter.finalize()
  const usageSignals = usageCollector.finalize()
  const styleSignals = styleCollector.finalize()

  return {
    id: sessionId || fileName,
    fileName,
    source: 'claude',
    messages: merged,
    startTime: merged[0]?.timestamp || '',
    endTime: merged[merged.length - 1]?.timestamp || '',
    cwd,
    version,
    model,
    totalTokens,
    messageCount: {
      user: merged.filter((message) => message.role === 'user').length,
      assistant: merged.filter((message) => message.role === 'assistant').length,
    },
    // 페이로드-프리 tier-1 집계 — 훅 레코드가 없으면 필드 생략 (임베드 크기)
    ...(hookSummary ? { hookSummary } : {}),
    // 모델별 응답 수 — 모델명 + 정수만 (식별자 없음)
    ...(modelResponses ? { modelResponses } : {}),
    // 사용 습관 신호 — 모델명 + 정수만 (식별자 없음)
    ...(usageSignals ? { usageSignals } : {}),
    ...(styleSignals ? { styleSignals } : {}),
  }
}

const CODEX_SETUP_PREFIXES = [
  '# AGENTS.md instructions',
  '<environment_context>',
  '<collaboration_mode>',
  '<permissions instructions>',
]

function extractCodexText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      const type = typeof block.type === 'string' ? block.type : ''
      if (!['input_text', 'output_text', 'summary_text', 'text'].includes(type)) return ''
      return typeof block.text === 'string' ? block.text : ''
    })
    .filter(Boolean)
    .join('\n')
}

function normalizeCodexUserText(text) {
  const trimmed = text.trim()
  if (!trimmed) return ''
  if (CODEX_SETUP_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return ''
  const marker = '## My request for Codex:'
  if (trimmed.includes(marker)) {
    return trimmed.split(marker).pop()?.trim() || ''
  }
  return trimmed
}

function parseCodexJsonl(text, fileName, options = {}) {
  const lines = text.trim().split('\n')
  const rawMessages = []
  let sessionId = ''
  let cwd = ''
  let version = ''
  let model = ''
  let totalTokens = { input: 0, output: 0, cachedInput: 0 }
  let pendingToolUses = []
  // Codex 는 assistant response_item 1건 = 응답 1건 (dedupe 키 없음). src/providers/codex.ts 와 동일.
  const modelCounter = createModelResponseCounter()
  // AI 협업 스타일 신호 — src/providers/codex.ts 와 동일 수집기·동일 위치.
  const styleCollector = createStyleSignalCollector('codex')

  for (const line of lines) {
    try {
      const record = JSON.parse(line)
      styleCollector.collect(record)
      if (record.type === 'session_meta') {
        sessionId = typeof record.payload?.id === 'string' ? record.payload.id : sessionId
        cwd = typeof record.payload?.cwd === 'string' ? record.payload.cwd : cwd
        version = typeof record.payload?.cli_version === 'string' ? record.payload.cli_version : version
        continue
      }
      if (record.type === 'turn_context') {
        cwd = typeof record.payload?.cwd === 'string' ? record.payload.cwd : cwd
        model = typeof record.payload?.model === 'string' ? record.payload.model : model
        continue
      }
      if (record.type === 'event_msg') {
        const total = record.payload?.info?.total_token_usage
        if (total) {
          totalTokens = {
            input: Number(total.input_tokens || 0),
            output: Number(total.output_tokens || 0),
            cachedInput: Number(total.cached_input_tokens || 0),
          }
        }
        continue
      }
      if (record.type !== 'response_item' || !record.payload) continue
      if (record.payload.type === 'function_call' && record.payload.name) {
        const previous = rawMessages[rawMessages.length - 1]
        if (previous?.role === 'assistant') {
          previous.toolUses.push(record.payload.name)
        } else {
          pendingToolUses.push(record.payload.name)
        }
        continue
      }
      if (record.payload.type !== 'message') continue
      if (record.payload.role !== 'user' && record.payload.role !== 'assistant') continue

      const textContent = extractCodexText(record.payload.content)
      const normalizedText = record.payload.role === 'user'
        ? normalizeCodexUserText(textContent)
        : textContent.trim()

      if (!normalizedText && pendingToolUses.length === 0) continue

      rawMessages.push({
        role: record.payload.role,
        text: normalizedText,
        timestamp: record.timestamp || '',
        model: record.payload.role === 'assistant' ? model : undefined,
        toolUses: pendingToolUses,
      })
      if (record.payload.role === 'assistant') modelCounter.add(model, null)
      pendingToolUses = []
    } catch { }
  }

  if (rawMessages.length === 0) return null

  const merged = []
  // merged 와 같은 인덱스 — 블록별 등장 순 distinct 모델 누산기 (src/parser.ts 와 동일 규칙)
  const blockModels = []
  for (const message of rawMessages) {
    const previous = merged[merged.length - 1]
    if (previous && previous.role === message.role) {
      previous.text = previous.text && message.text ? `${previous.text}\n\n${message.text}` : previous.text || message.text
      previous.timestamp = previous.timestamp || message.timestamp
      previous.toolUses = [...previous.toolUses, ...message.toolUses]
      if (!previous.model && message.model) previous.model = message.model
      const bm = blockModels[blockModels.length - 1]
      if (isAggregatableModel(message.model) && !bm.includes(message.model)) bm.push(message.model)
    } else {
      merged.push({
        ...message,
        toolUses: [...message.toolUses],
      })
      blockModels.push(isAggregatableModel(message.model) ? [message.model] : [])
    }
  }

  // 2종 이상인 블록에만 models 방출 — src/parser.ts 와 동일
  for (let i = 0; i < merged.length; i++) {
    if (blockModels[i].length >= 2) merged[i].models = blockModels[i]
  }

  // codex 메시지는 보통 짧아 cap 없이도 부담이 작고, SessionView 의 lazy
  // fetch 패턴이 아직 claude 만 지원해서 codex 본문은 풀로 들고 있는다.

  const modelResponses = modelCounter.finalize()
  const styleSignals = styleCollector.finalize()

  return {
    id: sessionId || fileName,
    fileName,
    source: 'codex',
    messages: merged,
    startTime: merged[0]?.timestamp || '',
    endTime: merged[merged.length - 1]?.timestamp || '',
    cwd,
    version,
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

function detectAndParse(content, fileName, options) {
  const first = content.slice(0, 1200)
  if (first.includes('"type":"session_meta"') || first.includes('"originator":"codex_') || first.includes('"type":"turn_context"')) {
    return parseCodexJsonl(content, fileName, options)
  }
  // Gemini CLI 로그에도 "sessionId" 가 있어 Claude 보다 먼저 판별한다.
  // 본문은 codex 와 같은 이유로 자르지 않는다.
  if (detectGemini(content)) {
    return parseGemini(content, fileName, options)
  }
  if (first.includes('"sessionId"') || first.includes('"file-history-snapshot"')) {
    return parseClaudeJsonl(content, fileName, options)
  }
  return null
}

function parseSessionFile(file, content, antigravityCwds, messageTextCap) {
  return detectAndParse(content, sessionFileNameFromPath(file.filePath), {
    messageTextCap,
    ...(file.source === 'gemini'
      ? { geminiClient: file.geminiClient, cwd: geminiCwd(file, antigravityCwds) }
      : {}),
  })
}

// ─── Server mode (--server) ──────────────────────────────────────────

if (!isStaticMode) {
  const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
  }

  function isAllowedPath(filePath) {
    const normalized = path.resolve(filePath)
    return logRoots.some((root) =>
      // Gemini 폴더에는 로그인 토큰 등 세션이 아닌 파일이 같이 있어 세션 파일만 연다
      root.source === 'gemini'
        ? findSessionFiles(root).some((sessionFile) => path.resolve(sessionFile) === normalized)
        : normalized.startsWith(path.resolve(root.dir))
    )
  }

  function serveStatic(req, res) {
    let urlPath = new URL(req.url, 'http://localhost').pathname
    if (urlPath === '/') urlPath = '/index.html'

    const filePath = path.join(distDir, urlPath)
    const resolved = path.resolve(filePath)
    if (!resolved.startsWith(path.resolve(distDir))) {
      res.statusCode = 403
      res.end('Forbidden')
      return
    }

    try {
      const data = fs.readFileSync(resolved)
      const ext = path.extname(resolved)
      res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream')
      res.end(data)
    } catch {
      res.statusCode = 404
      res.end('Not found')
    }
  }

  function handleSessions(_req, res) {
    const sessions = logRoots.flatMap((root) =>
      findSessionFiles(root).map((filePath) => ({
        path: filePath,
        name: sessionFileNameFromPath(filePath),
        project: root.source === 'claude' ? path.basename(path.dirname(filePath)) : root.source,
        size: fs.statSync(filePath).size,
        source: root.source,
      }))
    )
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify(sessions))
  }

  function handleSessionContent(req, res) {
    const url = new URL(req.url, 'http://localhost')
    const filePath = url.searchParams.get('path')
    if (!filePath || !filePath.endsWith('.jsonl') || !isAllowedPath(filePath)) {
      res.statusCode = 400
      res.end('Invalid path')
      return
    }
    try {
      const content = fs.readFileSync(filePath, 'utf-8')
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.end(content)
    } catch {
      res.statusCode = 404
      res.end('Not found')
    }
  }

  // Light-parsed session cache. Server reads + parses every jsonl once with a
  // message-text cap and keeps both the result array AND the serialized JSON
  // in memory. The pre-serialized string skips the per-request stringify cost
  // (≈1.7s for 1500 sessions / 24MB) so cache hits respond in tens of ms.
  let lightCachePromise = null
  // 로딩 화면이 "몇 개 중 몇 개째" 를 보여 줄 수 있게 남기는 진행 상황 (세션 파일 수 기준).
  // 세션이 많으면 첫 파싱에 수십 초가 걸려서, 숫자가 없으면 멈춘 것처럼 보인다.
  const lightProgress = { loaded: 0, total: 0 }

  async function buildLightCache(textCap) {
    const filesByRoot = logRoots.flatMap((root) =>
      findSessionFiles(root).map((filePath) => ({ ...root, filePath }))
    )
    lightProgress.total = filesByRoot.length
    lightProgress.loaded = 0
    const antigravityCwds = await loadAntigravityCwds()
    const sessions = []
    const concurrency = 32
    for (let i = 0; i < filesByRoot.length; i += concurrency) {
      const batch = filesByRoot.slice(i, i + concurrency)
      const results = await Promise.all(batch.map(async (f) => {
        try {
          const content = await fs.promises.readFile(f.filePath, 'utf-8')
          const session = parseSessionFile(f, content, antigravityCwds, textCap)
          if (session) {
            session.filePath = f.filePath
            return session
          }
          return null
        } catch {
          return null
        }
      }))
      for (const s of results) if (s) sessions.push(s)
      lightProgress.loaded = Math.min(i + concurrency, filesByRoot.length)
    }
    const json = JSON.stringify(sessions)
    return { sessions, json }
  }

  function getLightCache(fresh = false) {
    if (fresh || !lightCachePromise) {
      lightCachePromise = buildLightCache(4000).catch((err) => {
        // 다음 요청에서 재시도 가능하게 promise 초기화
        lightCachePromise = null
        throw err
      })
    }
    return lightCachePromise
  }

  async function handleLightSessions(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost')
      const fresh = url.searchParams.get('fresh') === '1'
      const cache = await getLightCache(fresh)
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(cache.json)
    } catch (err) {
      res.statusCode = 500
      res.end('Failed: ' + (err?.message || 'unknown'))
    }
  }

  // 훅 설정 인벤토리 + 관측 매칭 — light 캐시(hookSummary)와 대조해
  // observed/confidence 를 서버에서 계산한다. command 는 toServerHookEntries
  // 가 직렬화 경계에서 maskSecrets 적용 (loopback 응답 전용, 외부 전송 없음).
  async function handleHooks(_req, res) {
    try {
      const cache = await getLightCache()
      const { entries, errors } = scanHooks()
      const matched = matchHookEntries(entries, buildHookTelemetryRows(cache.sessions), process.cwd())
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ entries: toServerHookEntries(matched), errors }))
    } catch (err) {
      res.statusCode = 500
      res.end('Failed: ' + (err?.message || 'unknown'))
    }
  }

  // npm 공개 다운로드 집계 — CLI 기동 시 한 번 받아둔 값을 그대로 돌려준다.
  // 브라우저가 api.npmjs.org 를 직접 부르지 않게 하려는 것 (정적 모드가 값을
  // 구워 넣는 것과 같은 이유). 미조회/실패 시 null 이며 프론트는 no-data 처리.
  async function handleNpmStats(_req, res) {
    const stats = await npmDownloadsPromise
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify(stats))
  }

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname

    if (pathname === '/api/sessions') return handleSessions(req, res)
    if (pathname === '/api/session-content') return handleSessionContent(req, res)
    if (pathname === '/api/light-sessions') return handleLightSessions(req, res)
    if (pathname === '/api/load-progress') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify(lightProgress))
      return
    }
    if (pathname === '/api/hooks') return handleHooks(req, res)
    if (pathname === '/api/npm-stats') return handleNpmStats(req, res)
    if (pathname === '/api/skills') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify(scanSkills()))
      return
    }
    return serveStatic(req, res)
  })

  function tryListen(port, maxAttempts = 10) {
    return new Promise((resolve, reject) => {
      let attempts = 0
      function attempt() {
        server.listen(port + attempts, SERVER_HOST, () => resolve(port + attempts))
        server.once('error', (err) => {
          if (err.code === 'EADDRINUSE' && ++attempts < maxAttempts) {
            server.removeAllListeners('error')
            attempt()
          } else {
            reject(err)
          }
        })
      }
      attempt()
    })
  }

  await handleUpdate(await updateCheckPromise)

  const actualPort = await tryListen(DEFAULT_PORT)
  const localUrl = `http://localhost:${actualPort}`
  const url = isLoopbackHost(SERVER_HOST) ? localUrl : `http://${SERVER_HOST}:${actualPort}`

  // Pre-warm light parse cache in the background — 첫 클라이언트 요청이 오기 전에
  // 미리 파싱을 시작해 응답 지연을 줄인다. 실패해도 첫 요청 시 재시도된다.
  getLightCache().catch(() => {})

  // Count sessions for display
  const fileCount = logRoots.reduce((sum, root) => sum + findSessionFiles(root).length, 0)

  console.log()
  console.log('  Memradar')
  console.log('  ------------------------------')
  console.log('  Log dirs:  ')
  printLogRoots()
  console.log(`  Sessions:  ${fileCount}`)
  console.log(`  Server:    ${url}`)
  if (autoServer) {
    console.log()
    console.log('  세션 로그가 커서 서버 모드로 열었어요 (이 창을 닫으면 종료돼요).')
    console.log('  HTML 파일 한 장으로 받으려면: npx memradar --force-static')
  }
  if (!isLoopbackHost(SERVER_HOST)) {
    const lanIps = SERVER_HOST === '0.0.0.0' ? getLanIps() : []
    if (lanIps.length > 0) {
      console.log('  LAN URLs:')
      for (const ip of lanIps) {
        console.log(`    - http://${ip}:${actualPort}`)
      }
    }
    console.log()
    console.log('  ⚠️  네트워크 노출 모드 (--host ' + SERVER_HOST + ')')
    console.log('     같은 네트워크의 다른 기기에서 세션 로그를 볼 수 있습니다.')
    console.log('     공용 와이파이 등 신뢰하지 않는 네트워크에서는 사용을 피하세요.')
  }
  console.log('  ------------------------------')
  console.log('  Press Ctrl+C to stop')
  console.log()

  if (shouldOpenBrowser) {
    openBrowser(url)
  }

  process.on('SIGINT', () => {
    console.log('\n  Shutting down...\n')
    server.close(() => process.exit(0))
  })
  process.on('SIGTERM', () => {
    server.close(() => process.exit(0))
  })
} else {
  // ─── Static HTML mode (default) ─────────────────────────────────────

  (async () => {
    await handleUpdate(await updateCheckPromise)

  const outPath = process.env.MEMRADAR_OUTPUT_HTML || path.join(os.tmpdir(), 'memradar.html')

  const files = logRoots.flatMap((root) =>
    findSessionFiles(root).map((filePath) => ({ ...root, filePath }))
  )

  console.log()
  console.log('  Memradar (static)')
  console.log('  ------------------------------')
  console.log('  Log dirs:  ')
  printLogRoots()
  console.log(`  Sessions:  ${files.length}`)

  if (files.length === 0) {
    console.log('  No session files found.')
    console.log('  ------------------------------')
    process.exit(0)
  }

    // Pre-check: warn if total size exceeds 100MB
    const forceStatic = process.argv.includes('--force-static')
    if (!forceStatic) {
      let totalSize = 0
      for (const file of files) {
        try {
          totalSize += fs.statSync(file.filePath).size
        } catch { }
      }
      const totalMB = (totalSize / 1024 / 1024).toFixed(1)
      if (totalSize >= STATIC_MAX_BYTES) {
        console.log()
        console.log('  ⚠️  대용량 세션 감지 (' + totalMB + ' MB)')
        console.log('     정적 HTML 모드는 시간이 오래 걸릴 수 있습니다.')
        console.log('     서버 모드를 권장합니다: npx memradar@latest --server')
        console.log('     강제 실행: npx memradar --force-static')
        console.log('  ------------------------------')
        process.exit(1)
      }
    }

    console.log('  Parsing sessions...')
    const antigravityCwds = await loadAntigravityCwds()
    const sessions = []
    const concurrency = 32
    for (let i = 0; i < files.length; i += concurrency) {
      const batch = files.slice(i, i + concurrency)
      const results = await Promise.all(batch.map(async (file) => {
        try {
          const content = await fs.promises.readFile(file.filePath, 'utf-8')
          const session = parseSessionFile(file, content, antigravityCwds, 4000)
          if (session) {
            // 시크릿 마스킹 — 직렬화(임베드) 경계. 원본 .jsonl 은 불변, 메모리 객체만 변형.
            // 정적 HTML 에는 원문 시크릿이 아예 없어 공유 안전 (리빌 불가가 의도).
            // 서버 모드 API 는 무변경 — loopback 응답은 클라이언트 렌더에서 마스킹된다.
            session.messages = session.messages.map((m) => (m.text ? { ...m, text: maskSecrets(m.text).masked } : m))
            return session
          }
          return null
        } catch {
          return null
        }
      }))
      for (const s of results) if (s) sessions.push(s)
      const parsed = sessions.length
      process.stdout.write(`\r  Parsed:    ${parsed}/${files.length}`)
    }
    console.log()
    console.log(`  Parsed:    ${sessions.length}`)

    const assetsDir = path.join(distDir, 'assets')
    if (!fs.existsSync(assetsDir)) {
      console.error('dist/assets folder not found. Run `npm run build` first.')
      process.exit(1)
    }

    const assetFiles = fs.readdirSync(assetsDir)
    const jsFile = assetFiles.find((file) => file.endsWith('.js'))
    const cssFile = assetFiles.find((file) => file.endsWith('.css'))

    if (!jsFile || !cssFile) {
      console.error('Built JS/CSS assets are missing from dist/assets. Run `npm run build` again.')
      process.exit(1)
    }

    const jsContent = fs.readFileSync(path.join(assetsDir, jsFile), 'utf-8')
    const cssContent = fs.readFileSync(path.join(assetsDir, cssFile), 'utf-8')

    const skills = scanSkills()
    const escapeScript = (str) => str.replace(/<\/script/gi, '<\\/script')
    const safeSkills = escapeScript(JSON.stringify(skills))
    const safeJs = escapeScript(jsContent)

    // npm 공개 다운로드 집계 — CLI 가 받아 값으로 굽는다. 정적 HTML 은 공유·
    // 오프라인 열람 대상이라 브라우저가 api.npmjs.org 를 부르게 두면 (1) 남의
    // HTML 을 여는 제3자가 외부 요청을 일으키고 (2) file:// CORS 에 걸린다.
    let safeNpm = 'null'
    try {
      const npmStats = await npmDownloadsPromise
      if (npmStats) safeNpm = escapeScript(JSON.stringify(npmStats))
    } catch {
      safeNpm = 'null'
    }

    // 훅 설정 인벤토리 (공개 형태) — command 원문/filePath/timeout 미포함.
    // 정적 HTML 은 공유될 수 있으므로 비가역 다이제스트(commandKey)만 싣는다.
    let safeHooks = '[]'
    try {
      const { entries: hookEntries } = scanHooks()
      const matchedHooks = matchHookEntries(hookEntries, buildHookTelemetryRows(sessions), process.cwd())
      safeHooks = escapeScript(JSON.stringify(toPublicHookEntries(matchedHooks)))
    } catch {
      safeHooks = '[]'
    }

    // Stream-write the HTML so we never hold the full sessions array as a single
    // string. JSON.stringify on the whole array fails with "Invalid string length"
    // once the serialized payload approaches V8's max string length (~512MB).
    let skipped = 0
    const fd = fs.openSync(outPath, 'w')
    try {
      fs.writeSync(fd, `<!doctype html>
<html lang="ko">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Memradar</title>
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Noto+Sans+KR:wght@400;500;600;700&family=Noto+Serif+KR:wght@500;700&display=swap" rel="stylesheet" />
    <style>`)
      fs.writeSync(fd, cssContent)
      fs.writeSync(fd, `</style>
    </head>
    <body>
      <div id="root"></div>
      <script>window.__MEMRADAR_SESSIONS__=[`)

      for (let i = 0; i < sessions.length; i++) {
        let serialized
        try {
          serialized = escapeScript(JSON.stringify(sessions[i]))
        } catch {
          skipped++
          serialized = escapeScript(JSON.stringify({
            id: sessions[i]?.id || sessions[i]?.fileName || `session-${i}`,
            fileName: sessions[i]?.fileName || '',
            source: sessions[i]?.source || 'unknown',
            messages: [],
            _truncated: true,
          }))
        }
        if (i > 0) fs.writeSync(fd, ',')
        fs.writeSync(fd, serialized)
      }

      // __MEMRADAR_HOOKS__ 는 반드시 마지막 전역으로 남긴다 — tests/hook-events.test.mts
      // 가 `window.__MEMRADAR_HOOKS__=` ~ `;</script>` 를 리터럴로 잘라 파싱한다.
      // 새 전역은 그 앞(SKILLS 와 HOOKS 사이)에 끼워 넣을 것.
      fs.writeSync(fd, `];window.__MEMRADAR_SKILLS__=${safeSkills};window.__MEMRADAR_NPM__=${safeNpm};window.__MEMRADAR_HOOKS__=${safeHooks};</script>
      <script type="module">`)
      fs.writeSync(fd, safeJs)
      fs.writeSync(fd, `</script>
    </body>
  </html>`)
    } finally {
      fs.closeSync(fd)
    }

    const sizeBytes = fs.statSync(outPath).size
    const sizeMB = (sizeBytes / 1024 / 1024).toFixed(1)
    console.log(`  Output:    ${outPath} (${sizeMB} MB)`)
    if (skipped > 0) {
      console.log(`  Note:      ${skipped} session(s) too large to serialize — body omitted`)
    }
    console.log()
    console.log(`  ⚠ 이 HTML 파일에는 세션 대화 전문이 포함돼 있어요.`)
    console.log(`     다른 사람과 공유하기 전에 민감한 내용이 없는지 확인하세요.`)
    const HUGE_OUTPUT_THRESHOLD = 200 * 1024 * 1024
    const isHuge = sizeBytes > HUGE_OUTPUT_THRESHOLD
    if (isHuge) {
      console.log()
      console.log(`  ⚠ HTML이 ${sizeMB} MB로 매우 커서 브라우저에서 안 열리거나 멈플 수 있어요.`)
      console.log(`     서버 모드를 권장합니다: npx memradar@latest --server`)
    }
    console.log('  ------------------------------')
    console.log()

    if (shouldOpenBrowser && !isHuge) {
      await openBrowser(outPath)
    } else if (shouldOpenBrowser && isHuge) {
      console.log(`  (자동 열기 생략 — 위 경로를 직접 열어보거나 서버 모드를 사용하세요)`)
      console.log()
    }

    process.exit(0)
  })()
}
