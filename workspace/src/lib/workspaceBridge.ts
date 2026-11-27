// Workspace extension bridge: typed wrappers around the Tauri commands that
// power the coding-environment extensions (project folder + file explorer).
// All filesystem access is scoped server-side to the selected workspace root;
// .env files and credentials are refused upstream and never reach this layer.

export interface TreeNode {
  name: string
  rel: string
  is_dir: boolean
  children: TreeNode[] | null
}

export interface FileContent {
  rel: string
  content: string
  name: string
}

export interface WorkspaceInfo {
  name: string
  path: string
}

export const workspaceApi = {
  async openFolder(): Promise<WorkspaceInfo | null> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<WorkspaceInfo | null>('open_folder')
  },
  async getWorkspace(): Promise<WorkspaceInfo | null> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<WorkspaceInfo | null>('get_workspace')
  },
  async listTree(): Promise<TreeNode[]> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<TreeNode[]>('list_tree')
  },
  async readFile(rel: string): Promise<FileContent> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<FileContent>('read_file', { rel })
  },
}

/** True when running inside the Tauri desktop shell (vs the web app). */
export function isDesktop(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}
