/** 站点配置:以下均为通用默认值,私有部署用 .env.local(gitignored)覆盖,变量见 README */

/** 站点名(浏览器标签标题,main.tsx 运行时覆盖) */
export const APP_NAME: string = import.meta.env.VITE_APP_NAME ?? 'Emby Cinema Pro'

/** 注册页地址;留空则登录页不显示注册入口 */
export const REGISTER_URL: string = import.meta.env.VITE_REGISTER_URL ?? ''

/**
 * 备用反代线路(同一台 Emby 的另一条出口);留空则隐藏详情页"备用线路"入口。
 * 反代到源站 IP 时注意配 tls_server_name + Host 头;源站用 CF Origin 证书需跳过校验。
 */
export const MIRROR_SERVER: string = import.meta.env.VITE_MIRROR_SERVER ?? ''

/**
 * 同域模式:登录页隐藏服务器地址输入,固定用当前站点域名
 * (部署在本站 /stream/ 与 Emby 同域时开启;通用部署请保持关闭)
 */
export const SAME_ORIGIN_ONLY: boolean = import.meta.env.VITE_SAME_ORIGIN_ONLY === '1'

/** 登录页服务器地址占位符 */
export const SERVER_PLACEHOLDER: string = import.meta.env.VITE_SERVER_PLACEHOLDER ?? 'https://your-emby.example.com'

/** 登录页预填的默认服务器地址(多线路部署时方便用户,留空不预填) */
export const DEFAULT_SERVER: string = import.meta.env.VITE_DEFAULT_SERVER ?? ''
