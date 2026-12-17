export const isPortable = !!document.getElementById('embedded-scene')
export const guideUrl = isPortable ? '?guide=1' : './guide.html'

export function workspaceUrl(params: Record<string, string> = {}) {
  const path = isPortable ? '' : './'
  const query = new URLSearchParams(params).toString()
  return path + (query ? '?' + query : isPortable ? '?mode=browse' : '')
}
