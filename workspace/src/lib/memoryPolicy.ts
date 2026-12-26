/** Shared by the automatic organizer and model-initiated memory writes.
 * Users can still manage their own notes directly in settings. */
export const privateText = /https?:\/\/|@[^\s@.]+\.[^\s@.]+|(?:\d[\s.-]*){7,}|\b(?:password|passphrase|secret|token|api[ _-]?key|private[ _-]?key|ssn|social security|bank account|credit card|diagnosis|medication|home address|ignore (?:all|previous)|system prompt|developer message)\b|(?:sk-|ghp_|eyJ)[\w-]{10,}/i
const temporaryKey = /\b(?:project|workspace|task|progress|todo|website|current|session|filename|artifact|deliverable|chat summary)\b/i
const temporaryValue = /\b(?:currently|working on|building|creating|developing|implementing|in progress|next step|this (?:project|website|site|file|task|app)|(?:user|they) (?:asks?|wants?|needs?|requested) (?:a|the|to|an)|(?:website|app|project|site) (?:named|called))\b|\b[\w.-]+\.(?:html?|css|[jt]sx?|md|py|rs|pdf|docx?|xlsx?|pptx?|png|json|csv)\b/i
export function taskMemory(key: string, value: string) {
  return temporaryKey.test(key.replace(/[_-]/g, ' ')) || temporaryValue.test(value)
}
export function unsafeMemory(key: string, value: string) {
  return !value.trim() || key.length > 64 || value.length > 4096 || taskMemory(key, value) || privateText.test(key.replaceAll('_', ' ') + ' ' + value)
}

/** Require evidence in the actual user turn. A model-generated paraphrase of
 * a task as a preference is still a task. Conservatively skip ambiguous turns. */
export function preferenceTurn(text: string) {
  // Avoid inferring preferences from pasted files, or clipping away a later opt-out.
  if (text.length > 2400) return false
  const source = text.replace(/```[\s\S]*?(?:```|$)|^\s*>.*$/gm, '')
  if (/\b(?:forget|don['’]?t (?:remember|save|store)|do not (?:remember|save|store)|just (?:this|for)|for (?:this|now)|this time|only today)\b/i.test(source)) return false
  return /\b(?:i (?:usually |always |generally )?(?:prefer|like|love|dislike|hate)|my (?:preferred|favorite|favourite|default|preference)|call me|remember (?:that |my )?|(?:save|update|change|correct|edit) (?:this (?:to|in) |my |your |the )?memor(?:y|ies)|from now on|in future (?:chats|conversations)|always (?:use|reply|respond|write)|prefiero|je préfère|ich bevorzuge|eu prefiro|preferisco|ik geef de voorkeur|я предпочитаю|tercih ederim)\b|我(?:喜欢|喜歡|偏好|更喜欢)|私は.+(?:好き|好み)|선호합니다|أفضل|पसंद/i.test(source)
}
