import { useState } from 'react'
import { Navigate, useNavigate } from 'react-router-dom'
import { useApp } from '../state'
import { REGISTER_URL, SAME_ORIGIN_ONLY, SERVER_PLACEHOLDER, DEFAULT_SERVER, APP_NAME } from '../config'
import { buildServerUrl, normalizeServer, probeServerInfo, splitServerAndPort } from '../api/emby'

const REMEMBER_KEY = 'emby-web-player/rememberedLogin'

function loadRememberedLogin(): { username: string; password: string; remember: boolean } {
  try {
    const raw = localStorage.getItem(REMEMBER_KEY)
    if (!raw) return { username: '', password: '', remember: false }
    const obj = JSON.parse(raw) as { username?: unknown; password?: unknown }
    if (typeof obj?.username !== 'string' || typeof obj?.password !== 'string') {
      return { username: '', password: '', remember: false }
    }
    return { username: obj.username, password: obj.password, remember: true }
  } catch {
    return { username: '', password: '', remember: false }
  }
}

export default function Login() {
  const { auth, api, signIn } = useApp()
  const navigate = useNavigate()
  const remembered = loadRememberedLogin()

  const initServer = splitServerAndPort(
    SAME_ORIGIN_ONLY
      ? location.origin
      : localStorage.getItem('emby-web-player/lastServer') ?? DEFAULT_SERVER,
  )

  const [server, setServer] = useState(initServer.host)
  const [port, setPort] = useState(initServer.port)
  const [username, setUsername] = useState(remembered.username)
  const [password, setPassword] = useState(remembered.password)
  const [totp, setTotp] = useState('')
  const [showTotp, setShowTotp] = useState(false)
  const [remember, setRemember] = useState(remembered.remember)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [testState, setTestState] = useState<{ ok: boolean; msg: string } | null>(null)
  const [testing, setTesting] = useState(false)

  const serverAddr = () => (SAME_ORIGIN_ONLY ? normalizeServer(location.origin) : buildServerUrl(server, port))

  // 连接测试:自动探测 Emby / Jellyfin 公开接口,无需账号即刻反馈
  const testConnection = async () => {
    if (!server.trim()) return
    setTesting(true)
    setTestState(null)
    try {
      const target = serverAddr()
      const info = await probeServerInfo(target)
      const kind = info.serverType === 'jellyfin' ? 'Jellyfin' : 'Emby'
      setTestState({
        ok: true,
        msg: `✓ 已连接：${info.serverName} · ${kind}${info.version ? ` ${info.version}` : ''}`,
      })
    } catch {
      const httpsIssue = location.protocol === 'https:' && /^http:\/\//i.test(server.trim())
      setTestState({
        ok: false,
        msg: httpsIssue
          ? '✗ 本页是 HTTPS，无法直连 HTTP 服务器（浏览器混合内容拦截），请配置 HTTPS'
          : '✗ 连接失败：请检查服务器地址、端口及跨域（CORS）设置',
      })
    } finally {
      setTesting(false)
    }
  }

  if (auth) return <Navigate to="/" replace />

  const handleServerBlur = () => {
    if (!server.trim()) return
    const split = splitServerAndPort(server)
    setServer(split.host)
    if (split.port && !port.trim()) setPort(split.port)
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    setBusy(true)
    try {
      if (location.protocol === 'https:' && /^http:\/\//i.test(server.trim())) {
        setError('本页是 HTTPS，无法连接 HTTP 服务器（浏览器混合内容拦截），请使用 HTTPS 地址。')
        setBusy(false)
        return
      }
      const info = await api.login(serverAddr(), username.trim(), password, totp.trim())
      localStorage.setItem('emby-web-player/lastServer', info.server)
      if (remember) {
        localStorage.setItem(REMEMBER_KEY, JSON.stringify({ username: username.trim(), password }))
      } else {
        localStorage.removeItem(REMEMBER_KEY)
      }
      signIn(info)
      navigate('/')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) {
        setError(msg + '（若地址和端口无误，通常是服务器跨域 CORS 拦截或服务未启动）')
      } else {
        setError(msg)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="gx-login">
      <form className="gx-login-card glass" onSubmit={submit}>
        <div className="gx-brand-banner">
          <img
            src={`${import.meta.env.BASE_URL}brand/login-brand.png?v=3`}
            alt={APP_NAME}
            draggable={false}
          />
        </div>

        <p className="gx-login-sub">
          严格 DirectPlay 不增加服务器负载 · 浏览器本地解码 · 支持 ASS / SRT / PGS 位图字幕
        </p>

        <div className="gx-cap-badges">
          <span className="gx-cap-pill">Emby / Jellyfin</span>
          <span className="gx-cap-pill">严格零转码</span>
          <span className="gx-cap-pill">WebCodecs + WASM</span>
          <span className="gx-cap-pill">ASS / PGS 前端字幕</span>
          <span className="gx-cap-pill">Range 分块缓存</span>
        </div>

        {!SAME_ORIGIN_ONLY && (
          <>
            <div className="gx-field">
              <label htmlFor="lc-server">服务器地址（支持 Emby / Jellyfin）</label>
              <div className="gx-server-row">
                <input
                  id="lc-server"
                  className="glass-input"
                  value={server}
                  onChange={(e) => { setServer(e.target.value); setTestState(null) }}
                  onBlur={handleServerBlur}
                  placeholder={SERVER_PLACEHOLDER}
                  autoComplete="url"
                  inputMode="url"
                />
                <button
                  type="button"
                  className="glass-btn gx-test-btn"
                  onClick={() => { void testConnection() }}
                  disabled={testing || !server.trim()}
                >
                  {testing ? '测试中…' : '测试'}
                </button>
              </div>
            </div>

            <div className="gx-field">
              <label htmlFor="lc-port">端口（选填，HTTPS 默认 443 / Emby·Jellyfin 常用 8096·8920）</label>
              <input
                id="lc-port"
                className="glass-input"
                value={port}
                onChange={(e) => {
                  const v = e.target.value.replace(/[^\d]/g, '').slice(0, 5)
                  setPort(v)
                  setTestState(null)
                }}
                placeholder="留空使用默认端口，如 8096 / 8920"
                inputMode="numeric"
              />
              {testState && (
                <div className={`gx-test-result ${testState.ok ? 'ok' : 'bad'}`}>{testState.msg}</div>
              )}
            </div>
          </>
        )}

        <div className="gx-field">
          <label htmlFor="lc-user">用户名</label>
          <input
            id="lc-user"
            className="glass-input"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="输入 Emby / Jellyfin 账号"
            autoComplete="username"
          />
        </div>

        <div className="gx-field">
          <label htmlFor="lc-pass">密码</label>
          <input
            id="lc-pass"
            className="glass-input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="输入密码"
            autoComplete="current-password"
          />
        </div>

        <div className="gx-login-opts">
          <label className="gx-remember" title="账号密码仅保存在当前浏览器本地，公共设备请勿勾选">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            <span>记住账号密码</span>
          </label>
          <button
            type="button"
            className="gx-totp-toggle"
            onClick={() => setShowTotp((v) => !v)}
          >
            {showTotp ? '收起两步验证' : '两步验证 (2FA) ▾'}
          </button>
        </div>

        {showTotp && (
          <div className="gx-field">
            <label htmlFor="lc-totp">两步验证码（选填，未开启 2FA 留空）</label>
            <input
              id="lc-totp"
              className="glass-input"
              value={totp}
              onChange={(e) => setTotp(e.target.value)}
              placeholder="6 位动态码"
              inputMode="numeric"
              autoComplete="one-time-code"
            />
          </div>
        )}

        {error && <div className="gx-error">{error}</div>}

        <button
          className="glass-btn primary gx-submit"
          disabled={busy || !username || !password || (!SAME_ORIGIN_ONLY && !server)}
        >
          {busy ? '正在连接…' : '登录并开始观影'}
        </button>

        {REGISTER_URL && (
          <div className="gx-register">
            还没有账号？{' '}
            <a className="gx-link" href={REGISTER_URL} target="_blank" rel="noreferrer">
              立即注册
            </a>
          </div>
        )}
      </form>
    </div>
  )
}
