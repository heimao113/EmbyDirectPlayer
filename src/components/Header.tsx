import { useEffect, useRef, useState } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { useApp } from '../state'
import { APP_NAME } from '../config'
import AnimalAvatar, { AVATARS, DEFAULT_AVATAR, isValidAvatar } from './AnimalAvatar'
import { cleanLibraryName } from '../utils/libraryName'
import type { BaseItem } from '../api/types'

const avatarKey = (uid: string) => `ewp/avatar/${uid}`

/** 银河毛玻璃顶栏:Logo + 媒体库导航 + 搜索 + 用户头像(可换) */
export default function Header() {
  const { auth, api, signOut } = useApp()
  const navigate = useNavigate()
  const location = useLocation()
  const [term, setTerm] = useState('')
  const [views, setViews] = useState<BaseItem[]>([])

  // 头像:每个用户单独记忆;管理员可用专属黑猫头像
  const [avatarId, setAvatarId] = useState(DEFAULT_AVATAR)
  const [isAdmin, setIsAdmin] = useState<boolean | undefined>(auth?.isAdmin)
  const [menuOpen, setMenuOpen] = useState(false)
  const avatarBoxRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    api.views().then(setViews).catch(() => {})
  }, [api])

  // 切换账号时重读头像与管理员标记(旧版已下线的头像 id 回退到默认)
  useEffect(() => {
    if (!auth) return
    const saved = localStorage.getItem(avatarKey(auth.userId))
    setAvatarId(isValidAvatar(saved) ? (saved as string) : DEFAULT_AVATAR)
    setIsAdmin(auth.isAdmin)
  }, [auth, auth?.userId])

  // 老会话没有 isAdmin 字段:查一次用户信息补判
  useEffect(() => {
    if (!auth || auth.isAdmin !== undefined) return
    let cancelled = false
    api
      .userInfo(auth.userId)
      .then((u) => { if (!cancelled) setIsAdmin(Boolean(u?.Policy?.IsAdministrator)) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [api, auth])

  // 非管理员不能保留黑猫头像
  useEffect(() => {
    if (isAdmin === false && avatarId === 'blackcat') setAvatarId(DEFAULT_AVATAR)
  }, [isAdmin, avatarId])

  // 点外部关闭头像下拉
  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e: MouseEvent) => {
      if (avatarBoxRef.current && !avatarBoxRef.current.contains(e.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [menuOpen])

  const pickAvatar = (id: string) => {
    setAvatarId(id)
    setMenuOpen(false)
    if (auth) localStorage.setItem(avatarKey(auth.userId), id)
  }

  const doSearch = (e: React.FormEvent) => {
    e.preventDefault()
    if (term.trim()) navigate(`/library/search?q=${encodeURIComponent(term.trim())}`)
  }

  const isActive = (path: string) =>
    path === '/' ? location.pathname === '/' : location.pathname.startsWith(path)

  const shownAvatars = AVATARS.filter((a) => !a.adminOnly || isAdmin)

  return (
    <header className="app-header">
      <span className="logo" onClick={() => navigate('/')}>
        <span className="brand-logo">
          <img src={`${import.meta.env.BASE_URL}brand/icon.png`} alt="" draggable={false} />
        </span>
        <span className="logo-text">{APP_NAME}</span>
      </span>

      <nav className="nav-pills">
        <button className={`nav-pill ${isActive('/') ? 'active' : ''}`} onClick={() => navigate('/')}>首页</button>
        {views.map((v) => (
          <button
            key={v.Id}
            className={`nav-pill ${isActive(`/library/${v.Id}`) ? 'active' : ''}`}
            onClick={() => navigate(`/library/${v.Id}`)}
          >
            {cleanLibraryName(v.Name)}
          </button>
        ))}
      </nav>

      <div className="header-right">
        <form className="header-search" onSubmit={doSearch}>
          <span className="search-ico">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
          </span>
          <input
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            placeholder="搜索片名…"
          />
        </form>

        <div className="avatar-box" ref={avatarBoxRef}>
          <button
            className="avatar-btn"
            onClick={() => setMenuOpen((v) => !v)}
            title={`${auth?.userName ?? ''} · 点击更换头像`}
            aria-label="更换头像"
          >
            <AnimalAvatar id={avatarId} />
          </button>
          {menuOpen && (
            <div className="avatar-menu">
              <div className="avatar-menu-head">
                <span>选择头像</span>
                <span className="avatar-menu-name">{auth?.userName}</span>
              </div>
              <div className="avatar-grid">
                {shownAvatars.map((a) => (
                  <button
                    key={a.id}
                    className={`avatar-item ${a.id === avatarId ? 'active' : ''}`}
                    title={a.label}
                    onClick={() => pickAvatar(a.id)}
                  >
                    <AnimalAvatar id={a.id} />
                    {a.adminOnly && <span className="avatar-badge">管理员</span>}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <button
          className="btn-ghost"
          onClick={async () => {
            await api.logout().catch(() => {})
            signOut()
            // 用整页跳转而不是 SPA 路由:播放页/解码 worker 的 WASM 堆和内存缓存
            // 只有文档级刷新才会真正还给浏览器,登录页才不会被残留内存占着
            window.location.replace(`${import.meta.env.BASE_URL}login`)
          }}
        >
          退出
        </button>
      </div>
    </header>
  )
}
