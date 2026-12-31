async function request(path, options) {
  const response = await fetch(path, options)
  const data = await response.json()
  if (!response.ok) throw Object.assign(new Error(data.error || `request failed (${response.status})`), { data })
  return data
}
export const getHealth = (options) => request('/api/health', options)
export const getSessions = (filters = {}, options) => request(`/api/sessions?${new URLSearchParams(filters)}`, options)
export const getBoardInbox = (options) => request('/api/board-inbox', options)
export const getJournal = (repoSlug, taskSlug, adwId, options) => request(`/api/journal?${new URLSearchParams({ repo_slug: repoSlug, task_slug: taskSlug, adw_id: adwId })}`, options)
export const getSeatSessions = (repoSlug, taskSlug, adwId, role, options) => request(`/api/seat-sessions?${new URLSearchParams({ repo_slug: repoSlug, task_slug: taskSlug, adw_id: adwId, role })}`, options)
export const proposeAgentEdit = (role, field, value, tier = null) => request('/api/agents/propose', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, tier, field, value }) })

export const getAgentLibrary = () => request('/api/agent-library')
export const saveAgentFile = (input) => request('/api/agent-library/save', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(input) })


export const getSkillLibrary = () => request('/api/skill-library')
export const saveSkillFile = input => request('/api/skill-library/save', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)})
export const saveSkillRules = input => request('/api/skill-rules', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)})

