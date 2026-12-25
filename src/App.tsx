import { Suspense, lazy } from 'react'
import { Navigate, Outlet, Route, Routes, useLocation, useParams } from 'react-router-dom'
import { useApp } from './state'
import CosmosBackground from './components/CosmosBackground'
import Header from './components/Header'
import Login from './pages/Login'
import Home from './pages/Home'
import Library from './pages/Library'
import Detail from './pages/Detail'
const PlayerLite = lazy(() => import('./pages/PlayerLite'))
// 官方 AVPlayerUI 播放页实验:UI 不透传 findBestStream,AAC 声道修复无法注入,
// 暂不上线。文件保留在 src/pages/PlayerUIPage.tsx 待 libmedia 修复后评估

/**
 * 播放会话生命周期入口:按媒体 id 给 PlayerLite 分配独立 key。
 * 这样 SPA 切集/下一集时旧 PlayerLite 完整卸载(停止播放器、释放缓存/Worker),
 * 新 PlayerLite 重新挂载并创建自己的 AVPlayer,不会出现“旧播放器已销毁、新播放器未创建”。
 */
function PlayerRoute() {
  const { id } = useParams<{ id: string }>()
  return <PlayerLite key={id ?? 'unknown'} />
}

function RequireAuth() {
  const { auth } = useApp()
  if (!auth) return <Navigate to="/login" replace />
  return (
    <div className="app-shell">
      <Header />
      <main className="app-main">
        <Outlet />
      </main>
    </div>
  )
}

export default function App() {
  const { pathname } = useLocation()
  // 播放页本身是不透明全屏层,背景动画在下面看不见,暂停挂载可省 CPU/GPU 和 Canvas 内存
  const isPlayerPage = pathname.startsWith('/play/')
  return (
    <>
      {!isPlayerPage && <CosmosBackground />}
      <div className="app-layer">
        <Suspense fallback={null}>
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route element={<RequireAuth />}>
              <Route path="/" element={<Home />} />
              <Route path="/library/:id" element={<Library />} />
              <Route path="/item/:id" element={<Detail />} />
              <Route path="/play/:id" element={<PlayerRoute />} />
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </div>
    </>
  )
}
