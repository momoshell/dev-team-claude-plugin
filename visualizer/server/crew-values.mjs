// Plain values the server writes out for itself; every rule about them belongs to the crew binary.
export const LANE = /^[a-z0-9][a-z0-9-]{0,62}$/
export const HEX_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
export const TIERS = Object.freeze(['mechanical', 'build', 'judge'])
export const AGENT_ROLES = Object.freeze(['lead', 'planner', 'builder', 'reviewer', 'tech-lead'])

// What a row of `crew inbox --json` may hold.
export const INBOX_GROUPS = Object.freeze(['needs_you', 'running_lanes', 'other_lanes', 'busy_sessions', 'idle_sessions', 'lane_seats'])
export const INBOX_TEXT_FIELDS = Object.freeze(['name', 'state', 'need', 'reason', 'question', 'summary', 'pr', 'waiting_for', 'raw_state', 'directory'])
export const INBOX_KEY = /^(?:lane|session):[A-Za-z0-9_.!~*'()%-]+$/

// `owner/repo` in lower case, or null. Also used on rows another machine sent.
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
export const projectSlug = (value) => typeof value === 'string' && REPO_NAME.test(value)
  && !value.split('/').some((part) => part === '.' || part === '..') ? value.toLowerCase() : null
