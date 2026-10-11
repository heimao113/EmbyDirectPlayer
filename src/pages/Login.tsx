import { useState } from 'react'
import { Navigate, useNavigate } from 'react-router-dom'
import { useApp } from '../state'
import { REGISTER_URL, SAME_ORIGIN_ONLY, SERVER_PLACEHOLDER, DEFAULT_SERVER, APP_NAME } from '../config'
import { normalizeServer } from '../api/emby'

export default function Login() {
  const { auth, api, signIn } = useApp()
  const navigate = useNavigate()
  // 服务器地址:同域模式固定当前站点;通用模式显示输入框(记忆上次填写)
  const [server, setServer] = useState(() =>
    SAME_ORIGIN_ONLY
      ? location.origin
      : localStorage.getItem('emby-web-player/lastServer') ?? DEFAULT_SERVER,
  )
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [testState, setTestState] = useState<{ ok: boolean; msg: string } | null>(null)
  const [testing, setTesting] = useState(false)

  // 任意 Emby 服务器:地址规范化(补协议、去尾部斜杠和 /emby 后缀)
  const serverAddr = () => normalizeServer(server)

  // 连接测试:公开接口,无需账号,立刻反馈地址是否可用
  const testConnection = async () => {
    if (!server.trim()) return
    setTesting(true)
    setTestState(null)
    try {
      const base = normalizeServer(server)
      const res = await fetch(`${base}/emby/System/Info/Public`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const info = await res.json()
      setTestState({ ok: true, msg: `✓ 已连接:${info.ServerName} · Emby ${info.Version}` })
    } catch (e) {
      const httpsIssue = location.protocol === 'https:' && /^http:\/\//i.test(server.trim())
      setTestState({
        ok: false,
        msg: httpsIssue
          ? '✗ 本页是 HTTPS,HTTP 的 Emby 会被浏览器拦截——请给 Emby 配置 HTTPS'
          : '✗ 连接失败:检查地址是否正确、服务器是否在线',
      })
    } finally {
      setTesting(false)
    }
  }

  if (auth) return <Navigate to="/" replace />

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    setBusy(true)
    try {
      if (location.protocol === 'https:' && /^http:\/\//i.test(server.trim())) {
        setError('本页是 HTTPS,无法连接 HTTP 的 Emby(浏览器混合内容拦截)。请给 Emby 配置 HTTPS。')
        setBusy(false)
        return
      }
      const info = await api.login(serverAddr(), username.trim(), password)
      localStorage.setItem('emby-web-player/lastServer', info.server)
      signIn(info)
      navigate('/')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // 网络层失败多为 CORS 拦截或服务离线,给出可操作的排障方向
      if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) {
        setError(msg + '(若地址确认无误,通常是服务器跨域(CORS)配置拦截——可用官方客户端验证该服是否可用)')
      } else {
        setError(msg)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="login-page">
      <div className="login-bg" aria-hidden />
      <div className="login-shade" aria-hidden />
      <div className="login-layout">
        <div className="login-hero">
          <div className="login-brand">
            <img src={`${import.meta.env.BASE_URL}brand/login-brand.svg`} alt={APP_NAME} className="login-brand-img" />
          </div>
        </div>
        <form className="login-card" onSubmit={submit}>
          {!SAME_ORIGIN_ONLY && (
            <div className="lc-field">
              <label className="lc-label" htmlFor="lc-server">Emby 服务器地址</label>
              <div className="lc-server-row">
                <input
                  id="lc-server"
                  className="lc-input"
                  value={server}
                  onChange={(e) => { setServer(e.target.value); setTestState(null) }}
                  onBlur={() => { if (server.trim()) setServer(normalizeServer(server)) }}
                  placeholder={SERVER_PLACEHOLDER}
                  autoComplete="url"
                  inputMode="url"
                />
                <button type="button" className="lc-test-btn" onClick={() => { void testConnection() }} disabled={testing || !server.trim()}>
                  {testing ? '测试中…' : '测试'}
                </button>
              </div>
              {testState && (
                <div className={`lc-test-result ${testState.ok ? 'ok' : 'bad'}`}>{testState.msg}</div>
              )}
            </div>
          )}
          <div className="lc-field">
            <label className="lc-label" htmlFor="lc-user">用户名</label>
            <input
              id="lc-user"
              className="lc-input"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
            />
          </div>
          <div className="lc-field">
            <label className="lc-label" htmlFor="lc-pass">密码</label>
            <input
              id="lc-pass"
              className="lc-input"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
            />
          </div>
          {error && <div className="lc-error">{error}</div>}
          <button className="lc-submit" disabled={busy || !username || !password || (!SAME_ORIGIN_ONLY && !server)}>
            {busy ? '登录中…' : '登录'}
          </button>
          {REGISTER_URL && (
            <div className="lc-register">
              还没有账号?{' '}
              <a className="lc-link lc-link-strong" href={REGISTER_URL} target="_blank" rel="noreferrer">
                立即注册
              </a>
            </div>
          )}
        </form>
      </div>
    </div>
  )
}
