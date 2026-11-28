'use client'

import { useSyncExternalStore } from 'react'
import { getProjectUploads, type ProjectUploadSnapshot } from './uploadManager'

const EMPTY: ProjectUploadSnapshot = { tasks: new Map(), active: 0, bytesPerSecond: null, version: 0 }

// Live view of one project's in-browser uploads.
export function useProjectUploads(projectId: number) {
  const manager = getProjectUploads(projectId)
  const snapshot = useSyncExternalStore(manager.subscribe, manager.getSnapshot, () => EMPTY)
  return { manager, snapshot }
}
