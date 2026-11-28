import TopNav from '../components/TopNav'

// AI Photo Editor shell: the shared top nav only — no sidebar.
export default function EditorLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen pt-16 bg-[var(--pv-bg)]">
      <TopNav />
      <main className="max-w-5xl mx-auto px-4 sm:px-8 py-8 sm:py-10">
        {children}
      </main>
    </div>
  )
}
