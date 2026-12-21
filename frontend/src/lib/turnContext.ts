import * as documentStore from './storage/documents'
import * as taskPlanStore from './storage/taskPlans'

/** Compact, conversation-scoped state for tools that otherwise make the model
 * spend a call discovering whether a plan or local documents exist. */
export async function conversationToolContext(accountId: string, conversationId: string): Promise<{ role: 'user'; content: string; detail: string }> {
  const [plan, documents] = await Promise.all([
    taskPlanStore.latestPlan(accountId, conversationId),
    documentStore.listConversationDocuments(accountId, conversationId),
  ])
  const lines = ['[Current conversation tool context]']
  if (!plan) {
    lines.push('Task plan: none exists for this conversation. Do not call get_task_plan to check; create one only if the user requested multi-step work that needs tracking.')
  } else {
    lines.push(`Task plan: ${plan.title} (${plan.status}; plan id ${plan.id}).`)
    for (const task of plan.tasks) lines.push(`- ${task.id}: ${task.title} — ${task.status}${task.description ? `; ${task.description}` : ''}`)
    lines.push('Use this plan as the current source of truth; do not call get_task_plan just to rediscover it.')
  }
  if (documents.length) {
    lines.push(`Local documents in this conversation (${documents.length}): ${documents.map((doc) => `${doc.name} [${doc.kind}]`).join(', ')}.`)
    lines.push('Use read_document with the exact name before editing an existing document.')
  } else {
    lines.push('Local documents: none are saved in this conversation.')
  }
  return { role: 'user', content: lines.join('\n'), detail: `${plan ? 'Task plan and ' : ''}${documents.length} local document${documents.length === 1 ? '' : 's'} loaded` }
}
