'use client'

import { useState, useEffect } from 'react'
import { useRouter, useParams } from 'next/navigation'

type Photographer = { id: number; name: string; phone: string; specialization?: string }
type Booking      = { id: number; slot: string; eventName: string; location?: string; photographer: Photographer }
type EventDay     = { id: number; dayNumber: number; date: string; bookings: Booking[] }
type Event        = { id: number; coupleName: string; startDate: string; endDate: string; location?: string; days: EventDay[] }

const SLOTS = [
  { key: 'MORNING',   label: 'Morning',   time: '09:00 AM - 01:00 PM' },
  { key: 'AFTERNOON', label: 'Afternoon', time: '02:00 PM - 05:00 PM' },
  { key: 'EVENING',   label: 'Evening',   time: '06:00 PM - 11:00 PM' },
]

const EVENT_NAMES = ['Haldi Ceremony', 'Mehendi', 'Sangeet', 'Wedding Ceremony', 'Reception', 'Engagement', 'Welcome Dinner', 'Portraits', 'Other']

export default function EventDetail() {
  const router = useRouter()
  const { id } = useParams()

  const [event, setEvent]                   = useState<Event | null>(null)
  const [photographers, setPhotographers]   = useState<Photographer[]>([])
  const [activeDay, setActiveDay]           = useState(0)
  const [activeSlot, setActiveSlot]         = useState<string | null>(null)
  const [loading, setLoading]               = useState(true)
  const [error, setError]                   = useState('')
  const [addingDay, setAddingDay]           = useState(false)

  // Booking form
  const [selectedEvent, setSelectedEvent]               = useState('')
  const [selectedPhotographers, setSelectedPhotographers] = useState<number[]>([])
  const [bookingLocation, setBookingLocation]           = useState('')
  const [saving, setSaving]                             = useState(false)
  const [whatsappLinks, setWhatsappLinks]               = useState<{name: string; url: string}[]>([])

  const API = process.env.NEXT_PUBLIC_API_URL
  function getToken() { return localStorage.getItem('pruview_token') }

  async function loadData() {
    try {
      const [eventRes, photosRes] = await Promise.all([
        fetch(`${API}/api/crm/events/${id}`, { headers: { Authorization: `Bearer ${getToken()}` } }),
        fetch(`${API}/api/crm/photographers`,  { headers: { Authorization: `Bearer ${getToken()}` } })
      ])
      if (eventRes.status === 401) { router.push('/admin/login'); return }
      if (eventRes.status === 404) { router.push('/admin/crm'); return }
      const eventData = await eventRes.json()
      setEvent(eventData)
      setPhotographers(await photosRes.json())
    } catch { setError('Could not load event.') }
    finally   { setLoading(false) }
  }

  async function deleteEvent() {
    if (!confirm(`Delete "${event?.coupleName}"? This cannot be undone.`)) return
    await fetch(`${API}/api/crm/events/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${getToken()}` } })
    router.push('/admin/crm')
  }

  async function addDay() {
    if (!event) return
    setAddingDay(true)
    try {
      const lastDay  = event.days[event.days.length - 1]
      const nextDate = new Date(lastDay.date)
      nextDate.setDate(nextDate.getDate() + 1)
      const res  = await fetch(`${API}/api/crm/events/${id}/days`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
        body: JSON.stringify({ dayNumber: event.days.length + 1, date: nextDate.toISOString() })
      })
      const newDay = await res.json()
      setEvent(prev => prev ? { ...prev, days: [...prev.days, { ...newDay, bookings: [] }] } : prev)
      setActiveDay(event.days.length)
    } catch { setError('Could not add day.') }
    finally   { setAddingDay(false) }
  }

  async function deleteDay(day: EventDay) {
    if (day.dayNumber === 1 || !event) return
    const confirmed = confirm(
      'Are you sure you want to delete this day? All schedules and photographer assignments for this day will also be removed.'
    )
    if (!confirmed) return
    try {
      const res = await fetch(`${API}/api/crm/events/${id}/days/${day.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${getToken()}` }
      })
      const data = await res.json()
      if (!res.ok) { setError(data.message || 'Could not delete day.'); return }

      const deletedIndex = event.days.findIndex(d => d.id === day.id)
      const newDays = event.days.filter(d => d.id !== day.id)
      setEvent(prev => prev ? { ...prev, days: newDays } : prev)
      setActiveDay(prev => {
        if (deletedIndex < prev) return prev - 1
        return Math.min(prev, newDays.length - 1)
      })
      setActiveSlot(null)
    } catch { setError('Could not delete day.') }
  }

  function selectSlot(slot: string) {
    setActiveSlot(slot)
    setSelectedEvent('')
    setSelectedPhotographers([])
    setBookingLocation('')
    setError('')
  }

  function togglePhotographer(pid: number) {
    setSelectedPhotographers(prev => prev.includes(pid) ? prev.filter(p => p !== pid) : [...prev, pid])
  }

  function getBookingsForSlot(day: EventDay, slot: string) {
    return day.bookings.filter(b => b.slot === slot)
  }

  async function saveBooking(notify: boolean) {
    if (!selectedEvent || selectedPhotographers.length === 0 || !event) return
    const day = event.days[activeDay]
    if (!day) return
    setSaving(true)
    try {
      const results: any[] = []
      for (const photographerId of selectedPhotographers) {
        const res  = await fetch(`${API}/api/crm/bookings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
          body: JSON.stringify({ eventDayId: day.id, slot: activeSlot, eventName: selectedEvent, photographerId, location: bookingLocation || null })
        })
        if (!res.ok) { const d = await res.json(); setError(d.message); setSaving(false); return }
        const booking = await res.json()
        const photographer = photographers.find(p => p.id === photographerId)!
        results.push({ ...booking, photographer })
      }

      setEvent(prev => {
        if (!prev) return prev
        return {
          ...prev,
          days: prev.days.map((d, i) => {
            if (i !== activeDay) return d
            return { ...d, bookings: [...d.bookings, ...results] }
          })
        }
      })

      if (notify) {
        const slotInfo = SLOTS.find(s => s.key === activeSlot)!
        const dateStr  = new Date(day.date).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
        const links = selectedPhotographers.map(pid => {
          const p   = photographers.find(ph => ph.id === pid)!
          const msg = `Hi ${p.name},\n\nYou have been assigned for a photography booking:\n\nEvent: ${selectedEvent}\nDate: ${dateStr}\nTime: ${slotInfo.label} (${slotInfo.time})\nClient: ${event.coupleName}\nLocation: ${bookingLocation || event.location || 'TBD'}\n\nPlease confirm your availability.\n\nThank you!\nPruview CRM`
          return { name: p.name, url: `https://wa.me/${p.phone}?text=${encodeURIComponent(msg)}` }
        })
        setWhatsappLinks(links)
      }

      setActiveSlot(null)
      setSelectedEvent('')
      setSelectedPhotographers([])
      setBookingLocation('')
    } catch { setError('Could not save booking.') }
    finally   { setSaving(false) }
  }

  async function cancelBooking(bookingId: number, dayIndex: number) {
    if (!confirm('Cancel this booking?')) return
    await fetch(`${API}/api/crm/bookings/${bookingId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${getToken()}` } })
    setEvent(prev => {
      if (!prev) return prev
      return {
        ...prev,
        days: prev.days.map((d, i) => {
          if (i !== dayIndex) return d
          return { ...d, bookings: d.bookings.filter(b => b.id !== bookingId) }
        })
      }
    })
  }

  function formatDate(date: string) {
    return new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  }

  function formatFullDate(start: string, end: string) {
    const s = new Date(start).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    const e = new Date(end).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    return `${s} - ${e}`
  }

  useEffect(() => { loadData() }, [id])

  if (loading) return (
    <div className="min-h-screen flex items-center justify-center" style={{ backgroundColor: 'var(--pv-accent-tint-hover)' }}>
      <p className="text-[var(--pv-muted)]">Loading…</p>
    </div>
  )
  if (!event) return null

  const currentDay = event.days[activeDay]

  return (
    <div className="min-h-screen" style={{ backgroundColor: 'var(--pv-accent-tint-hover)' }}>

      {/* Header */}
      <div className="bg-[var(--pv-card)] border-b border-[var(--pv-accent-tint)] px-8 py-5">
        <div className="flex items-center gap-4 mb-1">
          <button onClick={() => router.push('/admin/crm')}
            className="w-8 h-8 flex items-center justify-center border border-[var(--pv-border)] rounded-lg text-[var(--pv-text-secondary)] hover:bg-[var(--pv-accent-tint-hover)] transition-all">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
          </button>
          <div className="flex-1">
            <h1 className="text-2xl font-bold text-[var(--pv-text)]">
              {event.coupleName}
            </h1>
            <p className="text-[var(--pv-muted)] text-sm">
              Edit Event Schedule • {formatFullDate(event.startDate, event.endDate)}
            </p>
          </div>
          <button onClick={deleteEvent} className="text-sm text-red-600 hover:text-red-700 transition-colors">
            Delete Event
          </button>
        </div>
      </div>

      <div className="px-8 py-6 max-w-7xl mx-auto">

        {/* Day tabs */}
        <div className="flex gap-2 mb-6 overflow-x-auto pb-1">
          {event.days.map((day, index) => (
            <div key={day.id}
              className={`flex items-center gap-1 pl-5 pr-1.5 py-1.5 rounded-full text-sm font-semibold whitespace-nowrap transition-all ${
                activeDay === index
                  ? 'bg-[var(--pv-accent)] text-[var(--pv-accent-on)]'
                  : 'bg-[var(--pv-card)] text-[var(--pv-text-secondary)] border border-[var(--pv-border)] hover:border-[var(--pv-accent)]'
              }`}
            >
              <button onClick={() => { setActiveDay(index); setActiveSlot(null) }}>
                Day {day.dayNumber}: {formatDate(day.date)}
              </button>
              {day.dayNumber !== 1 && (
                <button
                  onClick={() => deleteDay(day)}
                  title="Delete day"
                  className={`w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0 transition-colors ${
                    activeDay === index
                      ? 'text-[var(--pv-accent-on)]/70 hover:text-[var(--pv-accent-on)] hover:bg-black/10'
                      : 'text-[var(--pv-muted)] hover:text-red-600 hover:bg-red-50'
                  }`}
                >
                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
              )}
            </div>
          ))}
          <button onClick={addDay} disabled={addingDay}
            className="px-5 py-2.5 rounded-full text-sm font-semibold border border-dashed border-[var(--pv-accent)] text-[var(--pv-accent)] hover:bg-[var(--pv-accent-tint-hover)] transition-all whitespace-nowrap disabled:opacity-40"
          >
            {addingDay ? '…' : '+ Add Day'}
          </button>
        </div>

        {error && (
          <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 text-red-600 text-sm mb-4">
            {error}
          </div>
        )}

        {/* Split panel */}
        <div className="grid grid-cols-5 gap-5">

          {/* Left — Slot list */}
          <div className="col-span-3">
            <p className="text-sm font-semibold text-[var(--pv-muted)] mb-3">Select a time slot to edit</p>
            <div className="flex flex-col gap-3">
              {SLOTS.map(slot => {
                const slotBookings = currentDay ? getBookingsForSlot(currentDay, slot.key) : []
                const isSelected   = activeSlot === slot.key
                return (
                  <div key={slot.key}
                    onClick={() => selectSlot(slot.key)}
                    className={`bg-[var(--pv-card)] rounded-2xl border p-5 cursor-pointer transition-all ${
                      isSelected ? 'border-[var(--pv-accent)] ring-2 ring-[var(--pv-accent-tint)]' : 'border-[var(--pv-border)] hover:border-[var(--pv-accent)]'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-4">
                        <div className={`w-10 h-10 rounded-full flex items-center justify-center ${
                          isSelected ? 'bg-[var(--pv-accent)] text-[var(--pv-accent-on)]' : 'bg-[var(--pv-accent-tint-hover)] text-[var(--pv-accent)]'
                        }`}>
                          <span className="text-xs font-bold">{slot.key.slice(0,1)}</span>
                        </div>
                        <div>
                          <p className="text-xs text-[var(--pv-muted)] uppercase tracking-wide font-medium">
                            {slot.label} • {slot.time}
                          </p>
                          {slotBookings.length > 0 ? (
                            <p className="font-semibold text-[var(--pv-text)] mt-0.5">
                              {slotBookings[0].eventName}
                            </p>
                          ) : (
                            <p className="text-[var(--pv-muted)] mt-0.5">Unassigned</p>
                          )}
                        </div>
                      </div>
                      {slotBookings.length > 0 ? (
                        <span className="px-3 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded-full">
                          {slotBookings.length} Photographer{slotBookings.length > 1 ? 's' : ''}
                        </span>
                      ) : (
                        <span className="px-3 py-1 bg-[var(--pv-accent-tint-hover)] text-[var(--pv-muted)] text-xs font-medium rounded-full">
                          Available
                        </span>
                      )}
                    </div>

                    {/* Show existing bookings */}
                    {slotBookings.length > 0 && isSelected && (
                      <div className="mt-3 pt-3 border-t border-[var(--pv-border)] flex flex-wrap gap-2">
                        {slotBookings.map(b => (
                          <div key={b.id} className="flex items-center gap-2 bg-[var(--pv-accent-tint-hover)] px-3 py-1.5 rounded-full text-xs">
                            <span className="font-medium text-[var(--pv-accent)]">{b.photographer.name}</span>
                            <button onClick={e => { e.stopPropagation(); cancelBooking(b.id, activeDay) }}
                              className="text-[var(--pv-muted)] hover:text-red-600 transition-colors">
                              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>

          {/* Right — Slot details form */}
          <div className="col-span-2">
            {activeSlot ? (
              <div className="bg-[var(--pv-card)] rounded-2xl border border-[var(--pv-accent-tint)] p-6 sticky top-6">
                <div className="flex items-center justify-between mb-1">
                  <h3 className="font-bold text-[var(--pv-text)]">
                    {SLOTS.find(s => s.key === activeSlot)?.label} Slot Details
                  </h3>
                  <button onClick={() => setActiveSlot(null)} className="text-[var(--pv-muted)] hover:text-[var(--pv-text-secondary)] transition-colors">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                  </button>
                </div>
                <p className="text-xs text-[var(--pv-accent)] font-medium mb-5 bg-[var(--pv-accent-tint)] inline-block px-2 py-0.5 rounded">
                  {SLOTS.find(s => s.key === activeSlot)?.time}
                </p>

                <div className="flex flex-col gap-4">
                  <div>
                    <label className="block text-sm font-medium text-[var(--pv-text-secondary)] mb-1.5">Event Name</label>
                    <select value={selectedEvent} onChange={e => setSelectedEvent(e.target.value)}
                      className="w-full px-4 py-2.5 border border-[var(--pv-border)] rounded-xl text-sm text-[var(--pv-text)] focus:outline-none focus:border-[var(--pv-accent)] transition-all"
                    >
                      <option value="">Select event type...</option>
                      {EVENT_NAMES.map(n => <option key={n} value={n}>{n}</option>)}
                    </select>
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-[var(--pv-text-secondary)] mb-1.5">Assigned Photographers</label>
                    <div className="border border-[var(--pv-border)] rounded-xl p-3 min-h-[50px]">
                      {selectedPhotographers.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 mb-2">
                          {selectedPhotographers.map(pid => {
                            const p = photographers.find(ph => ph.id === pid)
                            return (
                              <div key={pid} className="flex items-center gap-1 bg-[var(--pv-accent-tint)] text-[var(--pv-accent)] px-2.5 py-1 rounded-full text-xs font-medium">
                                <span className="w-4 h-4 bg-[var(--pv-accent)] text-[var(--pv-accent-on)] rounded-full flex items-center justify-center text-[10px]">
                                  {p?.name[0]}
                                </span>
                                <span>{p?.name.split(' ')[0]} {p?.name.split(' ')[1]?.[0]}.</span>
                                <button onClick={() => togglePhotographer(pid)} className="hover:text-red-600 ml-0.5"><svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
                              </div>
                            )
                          })}
                          <button
                            onClick={() => {}}
                            className="text-xs text-[var(--pv-accent)] font-medium hover:underline"
                          >
                            + Add more
                          </button>
                        </div>
                      )}
                      <select
                        onChange={e => { if (e.target.value) { togglePhotographer(parseInt(e.target.value)); e.target.value = '' }}}
                        className="w-full text-sm text-[var(--pv-text-secondary)] focus:outline-none bg-transparent"
                        defaultValue=""
                      >
                        <option value="" disabled>
                          {selectedPhotographers.length === 0 ? 'Select photographers...' : 'Add more...'}
                        </option>
                        {photographers.filter(p => !selectedPhotographers.includes(p.id)).map(p => (
                          <option key={p.id} value={p.id}>{p.name}</option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-[var(--pv-text-secondary)] mb-1.5">
                      Location <span className="text-[var(--pv-muted)] font-normal">(Optional)</span>
                    </label>
                    <input type="text" value={bookingLocation} onChange={e => setBookingLocation(e.target.value)}
                      placeholder="Poolside Courtyard, The Ritz-Carlton"
                      className="w-full px-4 py-2.5 border border-[var(--pv-border)] rounded-xl text-sm text-[var(--pv-text)] focus:outline-none focus:border-[var(--pv-accent)] transition-all"
                    />
                  </div>

                  <div className="flex items-center justify-between pt-2">
                    <button onClick={() => setActiveSlot(null)}
                      className="text-sm text-[var(--pv-muted)] hover:text-[var(--pv-text-secondary)] transition-colors">
                      Cancel
                    </button>
                    <div className="flex gap-2">
                      <button onClick={() => saveBooking(false)}
                        disabled={saving || !selectedEvent || selectedPhotographers.length === 0}
                        className="px-4 py-2 border border-[var(--pv-border)] text-sm font-semibold text-[var(--pv-text-secondary)] rounded-xl hover:border-[var(--pv-accent)] hover:text-[var(--pv-accent)] disabled:opacity-40 transition-all"
                      >
                        Book
                      </button>
                      <button onClick={() => saveBooking(true)}
                        disabled={saving || !selectedEvent || selectedPhotographers.length === 0}
                        className="px-4 py-2 bg-[var(--pv-accent)] text-[var(--pv-accent-on)] text-sm font-semibold rounded-xl hover:bg-[var(--pv-accent-hover)] disabled:opacity-40 transition-all flex items-center gap-1.5"
                      >
                        Book & Notify
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="bg-[var(--pv-card)] rounded-2xl border border-dashed border-[var(--pv-accent-tint)] p-8 text-center h-fit">
                <div className="w-12 h-12 bg-[var(--pv-accent-tint-hover)] rounded-xl flex items-center justify-center mx-auto mb-3">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#60a5fa" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 8 8 12 12 16"/><line x1="16" y1="12" x2="8" y2="12"/></svg>
                </div>
                <p className="text-[var(--pv-muted)] text-sm">Select a time slot on the left to view details and assign photographers</p>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* WhatsApp confirmation */}
      {whatsappLinks.length > 0 && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-[var(--pv-card)] rounded-2xl p-8 w-full max-w-md">
            <div className="text-center mb-6">
              <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-3">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#16a34a" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
              </div>
              <h2 className="text-xl font-bold text-[var(--pv-text)]">Booking Confirmed</h2>
              <p className="text-[var(--pv-muted)] text-sm mt-1">Send WhatsApp notifications to each photographer</p>
            </div>
            <div className="flex flex-col gap-3 mb-5">
              {whatsappLinks.map((link, i) => (
                <a key={i} href={link.url} target="_blank" rel="noopener noreferrer"
                  className="flex items-center gap-3 px-4 py-3 bg-green-50 border border-green-200 rounded-xl hover:bg-green-100 transition-all"
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
                  <div>
                    <p className="text-sm font-semibold text-green-800">Send to {link.name}</p>
                    <p className="text-xs text-green-600">Click to open WhatsApp</p>
                  </div>
                </a>
              ))}
            </div>
            <button onClick={() => setWhatsappLinks([])}
              className="w-full py-3 bg-[var(--pv-accent)] text-[var(--pv-accent-on)] text-sm font-semibold rounded-xl hover:bg-[var(--pv-accent-hover)] transition-all">
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  )
}