/** Editable starting points, based only on context the user supplied. */
export function suggestedPrompts(useCase = 'Work', projectName?: string): string[] {
  if (projectName) return [
    `Explain the structure of ${projectName}`,
    'Find a small improvement in this project and explain it',
    'Help me understand a file in this project',
    'Review this project for potential bugs',
  ]
  const prompts: Record<string, string[]> = {
    Work: ['Turn my notes into clear next steps', 'Help me write something', 'Prepare an agenda for a meeting', 'Analyze a file or image'],
    Study: ['Explain a difficult idea simply', 'Quiz me on a topic I am studying', 'Help me make a study plan', 'Summarize my study notes'],
    Code: ['Explain this code', 'Help me debug an error', 'Review my code for improvements', 'Plan a small coding project'],
    Writing: ['Help me write something', 'Improve the clarity of my draft', 'Brainstorm an outline', 'Adjust the tone of my writing'],
    'Just curious': ['Explain a difficult idea simply', 'Compare two ideas', 'Brainstorm a few creative ideas', 'Help me explore a new topic'],
  }
  return prompts[useCase] ?? prompts.Work
}

export function attachmentPrompts(file: { name: string; mime: string }): string[] {
  if (file.mime.startsWith('image/')) return ['Describe this image', 'Extract the text from this image']
  if (file.mime.startsWith('audio/')) return ['Summarize this audio', 'List the key points from this audio']
  if (/\.(?:[cm]?[jt]sx?|py|rs|go|java|cpp|c|h|css|html|sh)$/i.test(file.name)) return ['Explain this code', 'Review this code for potential bugs']
  return ['Summarize this document', 'Extract the key points from this document']
}
