'use client'

import { Suspense, use } from 'react'
import { useSearchParams } from 'next/navigation'
import Workspace from '../../../components/workspace/Workspace'

// Phase 6 editing workspace: /admin/editor/projects/{id}/edit?photo={photoId}
function WorkspaceRoute({ projectId }: { projectId: number }) {
  const photo = Number(useSearchParams().get('photo'))
  return <Workspace projectId={projectId} initialPhotoId={Number.isInteger(photo) && photo > 0 ? photo : null} />
}

export default function EditWorkspacePage({ params }: { params: Promise<{ projectId: string }> }) {
  const projectId = Number(use(params).projectId)
  return <Suspense fallback={null}><WorkspaceRoute projectId={projectId} /></Suspense>
}
