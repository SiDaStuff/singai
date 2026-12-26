/** Editable starting points, based only on context the user supplied. */
export function suggestedPrompts(projectName?: string): string[] {
  if (projectName) return [
    `Explain the structure of ${projectName}`,
    'Find a small improvement in this project and explain it',
    'Help me understand a file in this project',
    'Review this project for potential bugs',
  ]
  return ['Turn my notes into clear next steps', 'Help me write something', 'Explain a difficult idea simply', 'Review my code for improvements']
}

export function attachmentPrompts(file: { name: string; mime: string }): string[] {
  if (file.mime.startsWith('image/')) return ['Describe this image', 'Extract the text from this image']
  if (file.mime.startsWith('audio/')) return ['Summarize this audio', 'List the key points from this audio']
  if (/\.(?:[cm]?[jt]sx?|py|rs|go|java|cpp|c|h|css|html|sh)$/i.test(file.name)) return ['Explain this code', 'Review this code for potential bugs']
  return ['Summarize this document', 'Extract the key points from this document']
}
