export interface AvatarDef {
  id: string
  label: string
  adminOnly?: boolean
}

/** 头像清单:图片在 public/avatars/*.webp;黑猫为管理员专用,其余用户可选 */
export const AVATARS: AvatarDef[] = [
  { id: 'blackcat', label: '黑猫 · 管理员专用', adminOnly: true },
  { id: 'shiba', label: '柴犬' },
  { id: 'redpanda', label: '小熊猫' },
  { id: 'bunny', label: '兔兔' },
  { id: 'bear', label: '小熊' },
  { id: 'fox', label: '小狐狸' },
]

export const DEFAULT_AVATAR = 'shiba'

export function isValidAvatar(id: string | null | undefined): boolean {
  return Boolean(id) && AVATARS.some((a) => a.id === id)
}

/** 卡通动物头像(使用 public/avatars 下的图片资源) */
export default function AnimalAvatar({ id }: { id: string }) {
  const def = AVATARS.find((a) => a.id === id) ?? AVATARS.find((a) => a.id === DEFAULT_AVATAR)!
  return (
    <img
      src={`${import.meta.env.BASE_URL}avatars/${def.id}.webp`}
      alt={def.label}
      draggable={false}
    />
  )
}
