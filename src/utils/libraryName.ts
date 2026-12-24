/** 去掉媒体库名的序号前缀,如 "A_动漫新番" → "动漫新番"、"B.推荐" → "推荐" */
export function cleanLibraryName(name: string): string {
  const cleaned = name.replace(/^\s*[A-Za-z]\s*[_\-.、:：]\s*/, '').trim()
  return cleaned || name
}
