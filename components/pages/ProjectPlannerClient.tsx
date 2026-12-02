'use client'

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import GhlForm from '../GhlForm'

// ─────────────────────────────────────────────────────────────────────────────
// Good Guys Contracting — homeowner project planner (hidden page)
//
// Five steps: confirm the home from a real Street View photo, say what the
// project is, answer the branch questions for that project, review a summary,
// request an in-person inspection and written estimate.
//
// THIS PAGE NEVER SHOWS A PRICE. No calculator, no range, no "projects like
// yours typically run". Roofing and siding prices depend on access, decking
// condition, layers, pitch and material, none of which a web form can see, and
// a number shown here becomes the number the homeowner believes. The whole
// output of this page is a booked inspection.
//
// GOOGLE IMAGERY RULES, which constrain the implementation more than the design:
//  · Street View imagery is DISPLAYED ONLY, through the permitted Maps Platform
//    service, as an <img> the browser loads. It is never fetched server-side,
//    never written to disk, never stored in GHL, never attached to the lead.
//    Only the formatted address and coordinates leave this page.
//  · The confirm card and the paper-clipped thumbnail on later steps use the
//    IDENTICAL image URL, so the browser serves the second one from cache and
//    only ONE Street View request is billed per confirmed home. Changing the
//    `size=` between the two would silently double the cost.
//  · Metadata is read through google.maps.StreetViewService, not the
//    /streetview/metadata REST endpoint. The REST endpoint sends no
//    Access-Control-Allow-Origin, so a browser fetch fails; the JS service is
//    free and consumes no quota either way.
//  · Google's attribution travels in two places: the watermark baked into the
//    static image (never crop or cover it) and the copyright string the
//    metadata returns, rendered under the photo.
//
// HONESTY ABOUT THE PHOTO. Street View returns the nearest available panorama,
// which is frequently not the subject building and is sometimes years old. This
// page never asserts the photo is the visitor's house. It asks. It shows the
// capture date and, when the panorama is far from the address, says so. The
// reject path is always available and always returns to the address step.
//
// COST CONTROLS live in the Google Cloud project `goodguys-planner-test`:
// per-session Autocomplete (free), an Essentials-only field mask on Place
// Details ($5/1k, not Pro's $17/1k), and daily quotas on every billable API.
// Widening the field mask below is a price increase — `displayName`,
// `rating`, `photos`, `editorialSummary` and anything else outside the list in
// PLACE_FIELDS move the call to the Pro or Enterprise tier.
//
// CONFIGURATION SWITCH. With NEXT_PUBLIC_GOOGLE_MAPS_KEY unset the page
// degrades to a plain typed address with no suggestions and no photo, and says
// so. It does not render a broken widget or a dead image. That is the clean way
// to disable or replace the Efferent test key.
//
// NOTE: NEXT_PUBLIC_* is inlined by Next at BUILD time, not read at runtime.
// Setting it in Coolify after a build does nothing until the app is rebuilt.
// ─────────────────────────────────────────────────────────────────────────────

const MAPS_KEY = process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY ?? ''

// Essentials-tier fields only. See the cost note above before adding to this.
const PLACE_FIELDS = ['formattedAddress', 'location', 'addressComponents'] as const

// Nassau + Suffolk bias, as a RECTANGLE.
//
// Used as locationBias rather than locationRestriction on purpose: the service
// area should be favored, but a valid address outside it must stay selectable,
// and locationRestriction would make an off-Island address impossible to pick.
//
// NOT a circle. The first version used a 60,000 m circle and every single
// Autocomplete request came back 400 `Invalid circle.radius. Radius must be
// between 0 and 50,000 meters.` — the element reported only a generic network
// error, so the field looked like it simply had no suggestions. Even at the
// legal 50,000 m a circle is the wrong shape here: Suffolk alone runs about 86
// miles end to end, so no single circle covers both counties. Bounds have no
// size cap and match the real geography, which is long and thin.
//
// Corners: Queens line and the south-shore barrier beaches in the south-west,
// Orient Point and Montauk in the north-east.
const LI_BIAS_BOUNDS = { south: 40.54, west: -73.78, north: 41.18, east: -71.85 }

// Street View still frame. ONE size for every placement on the page (see the
// caching note above). `source: 'outdoor'` keeps the result off indoor
// business panoramas, which is the usual wrong answer for a residential address.
const SV_SIZE = '800x500'
const SV_FOV = 80
const SV_PITCH = 8
const SV_SEARCH_RADIUS_M = 60

// Above this, the panorama is far enough from the address that saying nothing
// would be misleading. 45m is roughly the far side of a residential street
// plus a deep setback.
const SV_FAR_M = 45

// ─────────────────────────────────────────────────────────────────────────────
// PLACEHOLDER FORM — NOT THE RIGHT FORM.
//
// Good Guys' GHL account has five forms and every one is siding or James
// Hardie. There is no roofing form, and none of them carries hidden fields for
// this page's answers, so GHL silently discards anything the planner collects
// (H-27). GHL's API has no form-builder write endpoint, so this cannot be
// fixed from here.
//
// Consequence, stated plainly rather than hidden: a submission reaches the CRM
// with name, phone, email and gclid, and WITHOUT the project answers. The
// answers are shown to the visitor in the summary above the form and are lost
// on submit.
//
// This constant is the one line to change once a roofing planner form exists.
// Field spec for whoever builds it is in the vault alongside this build.
// ─────────────────────────────────────────────────────────────────────────────
const PLANNER_FORM_ID = 'puhKbvE5026OlrQ53J7j'
const PLANNER_FORM_NAME = 'Project Planner — inspection request (placeholder form)'

type LatLng = { lat: number; lng: number }

type Confirmed = {
  formattedAddress: string
  location: LatLng
  inServiceArea: boolean
}

type Pano =
  | { state: 'idle' }
  | { state: 'looking' }
  | { state: 'none' }
  | {
      state: 'found'
      imageUrl: string
      copyright: string
      captureDate: string
      metresFromAddress: number
    }

type Answers = {
  project: string
  roofAreas: string[]
  exteriorSections: string[]
  stormWhat: string
  stormWhen: string
  repairWhat: string
  timing: string
  priorities: string[]
  notSure: boolean
}

const EMPTY_ANSWERS: Answers = {
  project: '',
  roofAreas: [],
  exteriorSections: [],
  stormWhat: '',
  stormWhen: '',
  repairWhat: '',
  timing: '',
  priorities: [],
  notSure: false,
}

const PROJECTS = [
  { v: 'Roof replacement', d: 'Plan a new roofing system for the house.' },
  { v: 'Siding replacement', d: 'Plan a new exterior for the house.' },
  { v: 'Possible storm damage', d: 'Something happened and it needs looking at.' },
  { v: 'Roof or siding repair', d: 'A specific problem in one area.' },
  { v: 'Planning ahead', d: 'Not urgent — looking at timing and materials.' },
]

const ROOF_AREAS = [
  'Main roof over the house',
  'Garage',
  'Porch, portico or overhang',
  'Dormers',
  'Flat or low-slope section',
  'Addition or extension',
]

const EXTERIOR_SECTIONS = [
  'Front of the house',
  'Back of the house',
  'Both sides',
  'Garage',
  'Dormers or gables',
  'Trim, soffit and fascia',
]

const STORM_WHAT = [
  'Shingles or siding came off',
  'A tree or branch hit the house',
  'Water came inside',
  'Wind or hail went through the area',
  'Something looks wrong but I am not sure what',
]

const STORM_WHEN = [
  'In the last few days',
  'Within the last few weeks',
  'A month or more ago',
  'I am not sure when it started',
]

const REPAIR_WHAT = [
  'An active leak',
  'A stain on a ceiling or wall',
  'Missing or lifted shingles',
  'Loose, cracked or rotted siding',
  'Gutter, soffit or fascia',
  'Something else',
]

const TIMING = [
  'Within a couple of months',
  'Later this year',
  'Next year',
  'No timeline — just gathering information',
]

const PRIORITIES = [
  'Longest lifespan',
  'Best appearance',
  'Lowest maintenance',
  'Storm and wind resistance',
  'Energy efficiency',
  'Financing available',
]

const STEP_LABELS = [
  'Confirm your home',
  'Confirm your home',
  'Your project',
  'Project details',
  'Request your estimate',
]

// Initial bearing from the panorama to the address, so the camera faces the
// house instead of whichever way the car happened to be pointing.
function bearing(from: LatLng, to: LatLng): number {
  const rad = (d: number) => (d * Math.PI) / 180
  const deg = (r: number) => (r * 180) / Math.PI
  const p1 = rad(from.lat)
  const p2 = rad(to.lat)
  const dl = rad(to.lng - from.lng)
  const y = Math.sin(dl) * Math.cos(p2)
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl)
  return (deg(Math.atan2(y, x)) + 360) % 360
}

function metresBetween(a: LatLng, b: LatLng): number {
  const R = 6371000
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

// Nassau or Suffolk, read off the address components rather than guessed from
// the coordinates. An address outside the service area is allowed through —
// this only decides whether to tell the visitor we may not cover them.
function inNassauOrSuffolk(components: Array<{ longText?: string; types?: string[] }>): boolean {
  const county = components.find((c) => c.types?.includes('administrative_area_level_2'))
  const name = (county?.longText ?? '').toLowerCase()
  return name.includes('nassau') || name.includes('suffolk')
}

// A SPECIFIC BUILDING, not a street.
//
// Autocomplete will happily return a route when the typed house number does not
// exist on it: typing "100 Bay Walk, Saltaire" in QA came back as "Bay Walk,
// Islip, NY, USA", silently dropping the number. That geocodes to the middle of
// the road, so the Street View lookup points at nothing in particular and the
// estimator gets an address they cannot visit.
//
// Checked on the address COMPONENTS rather than by parsing formattedAddress,
// because the string is localized and reorderable while the component types are
// not (H-41 — match the identifier the system guarantees, never the label).
// addressComponents is already in the Essentials field mask, so this costs
// nothing extra.
function hasStreetNumber(components: Array<{ types?: string[] }>): boolean {
  return components.some((c) => c.types?.includes('street_number'))
}

let bootstrapped = false

// Google's documented inline bootstrap loader.
//
// DO NOT replace this with a plain <script src="…/maps/api/js"> plus onload.
// That was the first implementation and it fails: the script's `load` event
// fires BEFORE google.maps.importLibrary is installed, so the first
// importLibrary call throws `g.maps.importLibrary is not a function` while a
// manual call seconds later succeeds. Caught in local QA 2026-12-02; the
// symptom was the page silently falling back to the typed-address mode with a
// clean console and every Maps script returning 200.
//
// The bootstrap defines importLibrary SYNCHRONOUSLY as a queueing stub and
// resolves it through the API's own `callback` parameter, so awaiting it is
// safe on the first tick. Libraries are requested by name at call time rather
// than listed in the URL.
function ensureMapsBootstrap(): void {
  if (typeof window === 'undefined' || bootstrapped) return
  bootstrapped = true

  const win = window as unknown as Record<string, any>
  const root = win.google || (win.google = {})
  const maps = root.maps || (root.maps = {})
  if (maps.importLibrary) return

  const requested = new Set<string>()
  const params = new URLSearchParams({ key: MAPS_KEY, v: 'weekly' })
  const CB = '__ppMapsReady__'
  let pending: Promise<void> | null = null

  const load = () =>
    pending ||
    (pending = new Promise<void>((resolve, reject) => {
      const s = document.createElement('script')
      params.set('libraries', [...requested].join(','))
      params.set('callback', `google.maps.${CB}`)
      maps[CB] = resolve
      s.src = `https://maps.googleapis.com/maps/api/js?${params}`
      s.nonce = document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce || ''
      s.onerror = () => reject(new Error('maps-script-failed'))
      document.head.append(s)
    }))

  maps.importLibrary = (name: string, ...rest: unknown[]) => {
    requested.add(name)
    return load().then(() => maps.importLibrary(name, ...rest))
  }
}

export default function ProjectPlannerClient() {
  const [step, setStep] = useState(0)
  const [confirmed, setConfirmed] = useState<Confirmed | null>(null)
  const [pano, setPano] = useState<Pano>({ state: 'idle' })
  const [answers, setAnswers] = useState<Answers>(EMPTY_ANSWERS)
  const [mapsState, setMapsState] = useState<'off' | 'loading' | 'ready' | 'failed'>(
    MAPS_KEY ? 'loading' : 'off',
  )
  const [typedAddress, setTypedAddress] = useState('')
  // Set when Autocomplete returned a street rather than a specific building.
  const [incomplete, setIncomplete] = useState<string | null>(null)

  const acMount = useRef<HTMLDivElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  const announceId = useId()
  const typedId = useId()

  // ── Street View lookup. Metadata only; free and quota-exempt.
  const findPano = useCallback(async (target: LatLng) => {
    setPano({ state: 'looking' })
    try {
      ensureMapsBootstrap()
      const g = (window as unknown as { google: any }).google
      const { StreetViewService } = await g.maps.importLibrary('streetView')
      const svc = new StreetViewService()
      const res = await svc.getPanorama({
        location: target,
        radius: SV_SEARCH_RADIUS_M,
        source: 'outdoor',
      })
      const loc = res?.data?.location
      if (!loc?.pano || !loc?.latLng) return setPano({ state: 'none' })
      const panoAt = { lat: loc.latLng.lat(), lng: loc.latLng.lng() }
      const url =
        'https://maps.googleapis.com/maps/api/streetview' +
        `?size=${SV_SIZE}` +
        `&pano=${encodeURIComponent(loc.pano)}` +
        `&heading=${bearing(panoAt, target).toFixed(1)}` +
        `&pitch=${SV_PITCH}&fov=${SV_FOV}` +
        `&key=${encodeURIComponent(MAPS_KEY)}`
      setPano({
        state: 'found',
        imageUrl: url,
        copyright: res?.data?.copyright || '© Google',
        captureDate: res?.data?.imageDate || '',
        metresFromAddress: metresBetween(panoAt, target),
      })
    } catch {
      setPano({ state: 'none' })
    }
  }, [])

  // ── Place Autocomplete (New). Mounted once, on the address step only.
  useEffect(() => {
    if (!MAPS_KEY || step !== 0) return
    let cancelled = false
    let el: any = null

    ;(async () => {
      try {
        ensureMapsBootstrap()
        const g = (window as unknown as { google: any }).google
        const { PlaceAutocompleteElement } = await g.maps.importLibrary('places')
        if (cancelled || !acMount.current) return

        el = new PlaceAutocompleteElement({
          includedRegionCodes: ['us'],
          // Bias, not restriction — an off-Island address stays selectable.
          locationBias: LI_BIAS_BOUNDS,
        })
        el.id = 'planner-address'
        el.setAttribute('aria-label', 'Property street address')
        acMount.current.replaceChildren(el)
        setMapsState('ready')

        el.addEventListener('gmp-select', async (ev: any) => {
          const pred = ev?.placePrediction
          if (!pred) return
          const place = pred.toPlace()
          // Per-session Autocomplete billing requires the Details call to
          // close the session, which toPlace()/fetchFields() does for us.
          await place.fetchFields({ fields: [...PLACE_FIELDS] })
          const loc = place.location
          if (!loc) return
          const components = place.addressComponents ?? []

          // Stop here rather than advancing on a street-only match. The
          // visitor stays on this step with the field as they left it.
          if (!hasStreetNumber(components)) {
            setIncomplete(place.formattedAddress ?? '')
            return
          }
          setIncomplete(null)

          const target = { lat: loc.lat(), lng: loc.lng() }
          setConfirmed({
            formattedAddress: place.formattedAddress ?? '',
            location: target,
            inServiceArea: inNassauOrSuffolk(components),
          })
          setStep(1)
          findPano(target)
        })
      } catch {
        if (!cancelled) setMapsState('failed')
      }
    })()

    return () => {
      cancelled = true
      if (el) el.remove()
    }
  }, [step, findPano])

  // Move focus to the new step's heading so a keyboard or screen-reader user
  // lands where the content changed instead of at the top of the document.
  useEffect(() => {
    headingRef.current?.focus()
  }, [step])

  const restart = () => {
    setConfirmed(null)
    setPano({ state: 'idle' })
    setStep(0)
  }

  const toggle = (key: 'roofAreas' | 'exteriorSections' | 'priorities', v: string) =>
    setAnswers((a) => ({
      ...a,
      [key]: a[key].includes(v) ? a[key].filter((x) => x !== v) : [...a[key], v],
    }))

  // Branch step is complete when the branch's own required answer is given, or
  // when the visitor has said they are not sure. "Not sure" is always a valid
  // answer on this page; nobody is blocked for not knowing their roof.
  const branchReady = (() => {
    if (answers.notSure) return true
    switch (answers.project) {
      case 'Roof replacement':
        return answers.roofAreas.length > 0
      case 'Siding replacement':
        return answers.exteriorSections.length > 0
      case 'Possible storm damage':
        return !!answers.stormWhat && !!answers.stormWhen
      case 'Roof or siding repair':
        return !!answers.repairWhat
      case 'Planning ahead':
        return !!answers.timing
      default:
        return false
    }
  })()

  const summaryLines = (() => {
    const out: Array<[string, string]> = []
    if (confirmed) out.push(['Property', confirmed.formattedAddress])
    if (answers.project) out.push(['Project', answers.project])
    if (answers.notSure) out.push(['Detail', 'Not sure yet — wants an inspection to find out'])
    if (answers.roofAreas.length) out.push(['Roof areas', answers.roofAreas.join(', ')])
    if (answers.exteriorSections.length)
      out.push(['Exterior sections', answers.exteriorSections.join(', ')])
    if (answers.stormWhat) out.push(['What happened', answers.stormWhat])
    if (answers.stormWhen) out.push(['When', answers.stormWhen])
    if (answers.repairWhat) out.push(['Problem', answers.repairWhat])
    if (answers.timing) out.push(['Timing', answers.timing])
    if (answers.priorities.length) out.push(['Priorities', answers.priorities.join(', ')])
    return out
  })()

  return (
    <main className="pp">
      <PlannerStyles />

      <header className="pp-top">
        <span className="pp-brand">Good Guys Contracting</span>
        <span className="pp-top-note">Project planner</span>
      </header>

      <div className="pp-intro">
        <p className="pp-eyebrow">Roofing &amp; siding · Long Island</p>
        <h1 className="pp-h1">Let&rsquo;s get your project in front of the right person.</h1>
        <p className="pp-sub">
          Confirm the house, tell us what the project involves, and we&rsquo;ll come out, get on
          the roof, and put a written estimate together. This takes about a minute.
        </p>
      </div>

      <div className="pp-progress-wrap">
        <div className="pp-step-meta">
          <span>
            Step {Math.min(step + 1, 5)} of 5 · {STEP_LABELS[step]}
          </span>
          <span className="pp-dim">No obligation</span>
        </div>
        <div className="pp-progress" role="presentation">
          <span style={{ transform: `scaleX(${(step + 1) / 5})` }} />
        </div>
      </div>

      <p id={announceId} aria-live="polite" className="pp-sr">
        Step {Math.min(step + 1, 5)} of 5. {STEP_LABELS[step]}.
      </p>

      <section className="pp-card">
        {/* ── Step 0 · address ─────────────────────────────────────────── */}
        {step === 0 && (
          <div>
            <h2 className="pp-h2" tabIndex={-1} ref={headingRef}>
              First, which home is this for?
            </h2>
            {/* The degraded path has no suggestion list and no photo, so it must
                not promise either. Caught in QA 2026-12-02: with the key removed
                the page still read "pick your address from the list ... we'll
                pull up a Street View photo" above a plain text box. */}
            <p className="pp-sub">
              {mapsState === 'off' || mapsState === 'failed'
                ? 'Type the full property address, including the house number, and we’ll confirm it with you before anyone comes out.'
                : 'Start typing and pick your address from the list. We’ll pull up a Street View photo so you can check we’ve got the right house.'}
            </p>

            {mapsState === 'off' || mapsState === 'failed' ? (
              <div>
                <label className="pp-label" htmlFor={typedId}>
                  Property address
                </label>
                <input
                  id={typedId}
                  className="pp-input pp-input-block"
                  autoComplete="street-address"
                  placeholder="Street address, town, ZIP"
                  value={typedAddress}
                  onChange={(e) => setTypedAddress(e.target.value)}
                />
                <p className="pp-note">
                  Address suggestions and the Street View photo aren&rsquo;t available right now,
                  so type the address in full and we&rsquo;ll confirm it with you directly.
                </p>
                <div className="pp-actions pp-actions-end">
                  <button
                    className="pp-btn"
                    disabled={typedAddress.trim().length < 8}
                    onClick={() => {
                      setConfirmed({
                        formattedAddress: typedAddress.trim(),
                        location: { lat: 0, lng: 0 },
                        inServiceArea: true,
                      })
                      setPano({ state: 'none' })
                      setStep(2)
                    }}
                  >
                    Continue
                  </button>
                </div>
              </div>
            ) : (
              <>
                {/* The Google element is mounted imperatively into pp-ac-slot.
                    That slot is rendered with NO React children on purpose:
                    calling replaceChildren() on a node React also populates
                    makes React lose track of its own child, and the next
                    render dies with "removeChild ... not a child of this
                    node", which leaves the step frozen. Caught in local QA
                    2026-12-02. The loading input is a SIBLING of the slot,
                    never a child of it. */}
                <div className="pp-ac">
                  {mapsState === 'loading' && (
                    <input
                      className="pp-input pp-input-block"
                      placeholder="Loading address lookup…"
                      disabled
                      aria-label="Loading address lookup"
                    />
                  )}
                  <div className="pp-ac-slot" ref={acMount} />
                </div>
                {incomplete ? (
                  <p className="pp-note pp-note-flag" role="status">
                    That matched the street rather than a specific house &mdash; we got
                    &ldquo;{incomplete}&rdquo;. Add the house number and pick the suggestion that
                    shows it, so the estimator knows which property to visit.
                  </p>
                ) : (
                  <p className="pp-note">
                    Pick the exact address from the suggestions. You can change it on the next
                    screen if the photo isn&rsquo;t your house.
                  </p>
                )}
              </>
            )}
          </div>
        )}

        {/* ── Step 1 · confirm the home from Street View ───────────────── */}
        {step === 1 && confirmed && (
          <div>
            <h2 className="pp-h2" tabIndex={-1} ref={headingRef}>
              Is this your home?
            </h2>
            <p className="pp-sub">
              This is the closest Street View photo Google has for that address. It won&rsquo;t
              always be the right building, so have a look before you confirm.
            </p>

            <div className="pp-photo-card">
              {pano.state === 'looking' && (
                <div className="pp-photo-ph">
                  <b>Looking for a Street View photo…</b>
                </div>
              )}

              {pano.state === 'none' && (
                <div className="pp-photo-ph">
                  <b>No clear Street View photo for this address</b>
                  <span>
                    Google doesn&rsquo;t have a usable street-level photo here. That&rsquo;s
                    common on new construction, private roads and long driveways. You can carry
                    on without a photo — we&rsquo;ll see the house at the inspection, and you can
                    send your own photos later if you&rsquo;d like.
                  </span>
                </div>
              )}

              {pano.state === 'found' && (
                <>
                  {/* Plain <img>: the browser loads it straight from Google. Never
                      proxied, downloaded, cached by us or stored on the lead. */}
                  <img
                    className="pp-photo"
                    src={pano.imageUrl}
                    alt={`Street View photo of the area at ${confirmed.formattedAddress}`}
                  />
                  <div className="pp-photo-meta">
                    <div>
                      <b>{confirmed.formattedAddress}</b>
                      <span>
                        {pano.copyright}
                        {pano.captureDate ? ` · captured ${pano.captureDate}` : ''}
                      </span>
                    </div>
                  </div>
                  {pano.metresFromAddress > SV_FAR_M && (
                    <p className="pp-warn">
                      The nearest photo Google has is about{' '}
                      {Math.round(pano.metresFromAddress)} meters from the address, so this may
                      show a neighboring property rather than yours.
                    </p>
                  )}
                </>
              )}
            </div>

            {!confirmed.inServiceArea && confirmed.location.lat !== 0 && (
              <p className="pp-note pp-note-flag">
                That address looks like it&rsquo;s outside Nassau and Suffolk. You&rsquo;re
                welcome to carry on — we&rsquo;ll tell you honestly whether we cover it before
                anyone comes out.
              </p>
            )}

            <div className="pp-actions">
              <button className="pp-btn-ghost" onClick={restart}>
                No, change the address
              </button>
              {/* Confirming advances on its own. The prompt is explicit that there
                  is no second Continue button to press after answering a yes/no. */}
              <button className="pp-btn" onClick={() => setStep(2)}>
                {pano.state === 'found' ? 'Yes, this is my home' : 'Continue without a photo'}
              </button>
            </div>
          </div>
        )}

        {/* ── Step 2 · what brings you here ───────────────────────────── */}
        {step === 2 && confirmed && (
          <div>
            <HomeAttachment confirmed={confirmed} pano={pano} />
            <h2 className="pp-h2" tabIndex={-1} ref={headingRef}>
              What brings you here today?
            </h2>
            <p className="pp-sub">Pick the closest one. You can change it before you send.</p>

            <fieldset className="pp-fieldset">
              <legend className="pp-sr">What brings you here today?</legend>
              <div className="pp-choices">
                {PROJECTS.map((p) => (
                  <button
                    key={p.v}
                    type="button"
                    aria-pressed={answers.project === p.v}
                    className={`pp-choice${answers.project === p.v ? ' is-on' : ''}`}
                    onClick={() => {
                      setAnswers({ ...EMPTY_ANSWERS, project: p.v })
                      setStep(3)
                    }}
                  >
                    <strong>{p.v}</strong>
                    <small>{p.d}</small>
                  </button>
                ))}
              </div>
            </fieldset>

            <div className="pp-actions">
              <button className="pp-btn-ghost" onClick={() => setStep(1)}>
                Back
              </button>
            </div>
          </div>
        )}

        {/* ── Step 3 · branch detail ──────────────────────────────────── */}
        {step === 3 && confirmed && (
          <div>
            <HomeAttachment confirmed={confirmed} pano={pano} />
            <h2 className="pp-h2" tabIndex={-1} ref={headingRef}>
              {answers.project === 'Roof replacement' && 'Which parts of the roof?'}
              {answers.project === 'Siding replacement' && 'Which parts of the exterior?'}
              {answers.project === 'Possible storm damage' && 'What happened, and when?'}
              {answers.project === 'Roof or siding repair' && 'What are you seeing?'}
              {answers.project === 'Planning ahead' && 'What matters most, and when?'}
            </h2>
            <p className="pp-sub">
              Rough answers are fine. We&rsquo;re not diagnosing anything from here — this just
              tells the estimator what to bring.
            </p>

            {answers.project === 'Roof replacement' && (
              <CheckGroup
                legend="Roof areas"
                options={ROOF_AREAS}
                selected={answers.roofAreas}
                onToggle={(v) => toggle('roofAreas', v)}
              />
            )}

            {answers.project === 'Siding replacement' && (
              <CheckGroup
                legend="Exterior sections"
                options={EXTERIOR_SECTIONS}
                selected={answers.exteriorSections}
                onToggle={(v) => toggle('exteriorSections', v)}
              />
            )}

            {answers.project === 'Possible storm damage' && (
              <>
                <RadioGroup
                  legend="What happened"
                  options={STORM_WHAT}
                  value={answers.stormWhat}
                  onPick={(v) => setAnswers((a) => ({ ...a, stormWhat: v }))}
                />
                <RadioGroup
                  legend="When"
                  options={STORM_WHEN}
                  value={answers.stormWhen}
                  onPick={(v) => setAnswers((a) => ({ ...a, stormWhen: v }))}
                />
              </>
            )}

            {answers.project === 'Roof or siding repair' && (
              <RadioGroup
                legend="What you are seeing"
                options={REPAIR_WHAT}
                value={answers.repairWhat}
                onPick={(v) => setAnswers((a) => ({ ...a, repairWhat: v }))}
              />
            )}

            {answers.project === 'Planning ahead' && (
              <>
                <RadioGroup
                  legend="Timing"
                  options={TIMING}
                  value={answers.timing}
                  onPick={(v) => setAnswers((a) => ({ ...a, timing: v }))}
                />
                <CheckGroup
                  legend="What matters most"
                  options={PRIORITIES}
                  selected={answers.priorities}
                  onToggle={(v) => toggle('priorities', v)}
                />
              </>
            )}

            <label className="pp-notsure">
              <input
                type="checkbox"
                checked={answers.notSure}
                onChange={(e) => setAnswers((a) => ({ ...a, notSure: e.target.checked }))}
              />
              <span>
                I&rsquo;m not sure — I&rsquo;d rather someone looked at it and told me.
              </span>
            </label>

            <div className="pp-actions">
              <button className="pp-btn-ghost" onClick={() => setStep(2)}>
                Back
              </button>
              <button className="pp-btn" disabled={!branchReady} onClick={() => setStep(4)}>
                Review and continue
              </button>
            </div>
          </div>
        )}

        {/* ── Step 4 · summary + estimate request ─────────────────────── */}
        {step === 4 && confirmed && (
          <div>
            <HomeAttachment confirmed={confirmed} pano={pano} />
            <h2 className="pp-h2" tabIndex={-1} ref={headingRef}>
              Here&rsquo;s your project
            </h2>
            <p className="pp-sub">
              Check this over, then send it across and we&rsquo;ll arrange a time to come out.
            </p>

            <dl className="pp-summary">
              {summaryLines.map(([k, v]) => (
                <div key={k} className="pp-summary-row">
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>

            {/* No price. No range. No calculator. See the header comment. */}
            <div className="pp-ask">
              <h3>Next step: an in-person inspection and a written estimate</h3>
              <p>
                Roofing and siding costs come down to access, the condition of what&rsquo;s
                underneath, how many layers are on there and which material you choose.
                Nobody can see that from a web page, so we don&rsquo;t guess at a number. We
                come out, get up there, and put it in writing.
              </p>
            </div>

            <div className="pp-form">
              <GhlForm formId={PLANNER_FORM_ID} height={620} formName={PLANNER_FORM_NAME} />
            </div>

            <div className="pp-actions">
              <button className="pp-btn-ghost" onClick={() => setStep(3)}>
                Back
              </button>
            </div>
          </div>
        )}
      </section>

      <footer className="pp-foot">
        <p>
          Good Guys Contracting · Licensed and insured · Nassau &amp; Suffolk, Long Island
        </p>
        {MAPS_KEY && <p className="pp-dim">Address lookup and street-level imagery by Google.</p>}
      </footer>
    </main>
  )
}

// The paper-clipped card that carries the confirmed home through the later
// steps. Same image URL as the big card on step 1, so it is a cache hit and
// not a second billed Street View request.
function HomeAttachment({ confirmed, pano }: { confirmed: Confirmed; pano: Pano }) {
  return (
    <div className="pp-attach">
      <span className="pp-clip" aria-hidden="true">
        &#128206;
      </span>
      <div className="pp-attach-thumb">
        {pano.state === 'found' ? (
          <img src={pano.imageUrl} alt="" />
        ) : (
          <span className="pp-attach-none">No Street View photo</span>
        )}
      </div>
      <div className="pp-attach-copy">
        <b>{confirmed.formattedAddress}</b>
        <span>
          {pano.state === 'found'
            ? `Confirmed from Street View · ${pano.copyright}`
            : 'Confirmed by address'}
        </span>
      </div>
    </div>
  )
}

function CheckGroup({
  legend,
  options,
  selected,
  onToggle,
}: {
  legend: string
  options: string[]
  selected: string[]
  onToggle: (v: string) => void
}) {
  return (
    <fieldset className="pp-fieldset">
      <legend className="pp-legend">{legend}</legend>
      <div className="pp-grid">
        {options.map((o) => (
          <label key={o} className={`pp-check${selected.includes(o) ? ' is-on' : ''}`}>
            <input type="checkbox" checked={selected.includes(o)} onChange={() => onToggle(o)} />
            <span>{o}</span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}

function RadioGroup({
  legend,
  options,
  value,
  onPick,
}: {
  legend: string
  options: string[]
  value: string
  onPick: (v: string) => void
}) {
  return (
    <fieldset className="pp-fieldset">
      <legend className="pp-legend">{legend}</legend>
      <div className="pp-grid">
        {options.map((o) => (
          <label key={o} className={`pp-check${value === o ? ' is-on' : ''}`}>
            <input
              type="radio"
              name={legend.replace(/\s+/g, '-').toLowerCase()}
              checked={value === o}
              onChange={() => onPick(o)}
            />
            <span>{o}</span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}

// Styles are scoped under .pp and every selector is prefixed, so nothing here
// can reach the shared chrome (Fab, DniSwap, GHL chat) that the root layout
// mounts. No bare element rules, no @scope.
function PlannerStyles() {
  return (
    <style>{`
/* DARK-MODE DEFENCE. This page is a light-only design (cream ground, hardcoded
   light colors in :root below) but it never SAID so, and a browser defaults to
   "whatever the OS wants". On a visitor whose OS is in dark mode Chrome then
   draws every UA-rendered surface dark: native checkbox and radio fills, the
   caret, selection colors, scrollbars.

   Google's <gmp-place-autocomplete> is the worst case and the reason this rule
   exists. It declares color-scheme: light dark ON ITSELF, so on a dark-mode
   visitor it rendered as a solid black bar (rgb(19,19,20), white text) sitting
   on the cream card, with the suggestion dropdown to match. Because the element
   sets the property on itself, declaring it on :root does NOT reach it --
   measured on the live page 2026-12-02, root-level had no effect and the
   element-level rule fixed it immediately. So it needs its own rule; do not
   delete the second line thinking the first covers it.

   Invisible in local QA because Playwright defaults to a LIGHT color scheme,
   so the test browser was not the browser a visitor uses. Caught only by
   opening the deployed page in a real dark-mode Chrome. */
:root{color-scheme:light}
gmp-place-autocomplete{color-scheme:light}
.pp{--ink:#171717;--muted:#5f6b66;--line:#e2e6e3;--paper:#fff;--ground:#f6f5f1;--accent:#1f5c4a;--accent-soft:#e9f1ed;--flag:#8a6a2f;
  max-width:860px;margin:0 auto;padding:22px 20px 60px;color:var(--ink);
  font-family:Lato,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--ground)}
.pp *{box-sizing:border-box}
.pp-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.pp-top{display:flex;justify-content:space-between;align-items:baseline;gap:14px;padding-bottom:16px;border-bottom:1px solid var(--line)}
.pp-brand{font-family:Montserrat,sans-serif;font-weight:700;letter-spacing:.02em;font-size:15px}
.pp-top-note,.pp-dim{color:var(--muted);font-size:12.5px}
.pp-intro{padding:26px 0 20px}
.pp-eyebrow{margin:0;font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:var(--accent);font-weight:700}
.pp-h1{font-family:"Cormorant Garamond",Georgia,serif;font-weight:500;font-size:clamp(28px,4.4vw,42px);line-height:1.08;letter-spacing:-.02em;margin:10px 0 10px}
.pp-sub{margin:0 0 20px;color:var(--muted);max-width:60ch;line-height:1.55}
.pp-progress-wrap{margin-bottom:14px}
.pp-step-meta{display:flex;justify-content:space-between;gap:12px;font-size:12.5px;color:var(--muted);margin-bottom:8px}
.pp-progress{height:4px;background:#e7ebe8;border-radius:99px;overflow:hidden}
/* scaleX rather than width: animating width relayouts the bar on every frame.
   transform-origin pins the growth to the left edge. */
.pp-progress>span{display:block;height:100%;width:100%;background:var(--accent);border-radius:99px;transform-origin:left center;transition:transform .22s ease}
.pp-card{background:var(--paper);border:1px solid var(--line);border-radius:16px;padding:26px}
.pp-h2{font-family:"Cormorant Garamond",Georgia,serif;font-weight:500;font-size:clamp(23px,3.1vw,31px);line-height:1.14;letter-spacing:-.015em;margin:0 0 8px}
.pp-h2:focus{outline:none}
/* The step heading takes programmatic focus on every step change so a keyboard
   or screen-reader user lands where the content changed. Keep the ring, but
   inline-block so it hugs the words instead of drawing a box the full width of
   the card, which reads as an input field rather than a focus cue. */
.pp-h2:focus-visible{outline:2px solid var(--accent);outline-offset:3px;border-radius:3px;display:inline-block}
.pp-label{display:block;font-weight:700;font-size:12.5px;margin-bottom:6px}
.pp-input{border:1px solid var(--line);border-radius:10px;padding:12px 13px;font:inherit;background:#fff;color:var(--ink)}
.pp-input-block{display:block;width:100%}
.pp-input:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.pp-ac{min-height:46px}
.pp-ac gmp-place-autocomplete{width:100%;display:block}
.pp-note{font-size:12.5px;color:var(--muted);margin:10px 0 0;line-height:1.5}
.pp-note-flag{border:1px solid #e3d5b4;background:#fbf6ec;color:#6b5527;padding:11px 13px;border-radius:10px;margin-top:14px;font-size:13px;line-height:1.5}
.pp-photo-card{margin:18px 0 0;border:1px solid var(--line);border-radius:14px;overflow:hidden;background:#eef1ee}
.pp-photo{display:block;width:100%;height:auto;aspect-ratio:8/5;object-fit:cover}
.pp-photo-ph{min-height:220px;display:grid;place-items:center;text-align:center;padding:28px;color:var(--muted)}
.pp-photo-ph b{display:block;color:var(--ink);margin-bottom:6px;font-size:15px}
.pp-photo-ph span{display:block;max-width:46ch;font-size:13px;line-height:1.55}
.pp-photo-meta{padding:12px 14px;background:#fff;display:flex;justify-content:space-between;gap:12px;align-items:center;font-size:13px;border-top:1px solid var(--line)}
.pp-photo-meta b{display:block}
.pp-photo-meta span{color:var(--muted);font-size:12px}
.pp-warn{margin:0;padding:10px 14px;background:#fbf6ec;color:#6b5527;font-size:12.5px;border-top:1px solid #efe4cd;line-height:1.5}
.pp-attach{position:relative;display:grid;grid-template-columns:148px minmax(0,1fr);gap:14px;align-items:center;margin:0 0 24px;padding:11px;border:1px solid var(--line);border-radius:13px;background:#fafbf9}
.pp-clip{position:absolute;right:11px;top:9px;font-size:16px;color:var(--accent);transform:rotate(32deg)}
.pp-attach-thumb{height:92px;border-radius:9px;overflow:hidden;background:#e9eeeb;display:grid;place-items:center}
.pp-attach-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.pp-attach-none{font-size:11.5px;color:var(--muted);text-align:center;padding:8px;line-height:1.4}
.pp-attach-copy{padding-right:26px;min-width:0}
.pp-attach-copy b{display:block;font-size:13.5px;line-height:1.35}
.pp-attach-copy span{display:block;color:var(--muted);font-size:11.5px;margin-top:3px}
.pp-fieldset{border:0;padding:0;margin:0 0 18px;min-width:0}
.pp-legend{font-size:11.5px;text-transform:uppercase;letter-spacing:.11em;color:var(--muted);font-weight:700;padding:0;margin-bottom:9px}
.pp-choices{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:11px}
.pp-choice{border:1px solid var(--line);background:#fff;border-radius:13px;text-align:left;padding:15px;min-height:88px;color:var(--ink);cursor:pointer;font:inherit;transition:border-color .14s,transform .14s}
.pp-choice:hover{border-color:#9bb5ab;transform:translateY(-1px)}
.pp-choice:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.pp-choice.is-on{border-color:var(--accent);background:var(--accent-soft)}
.pp-choice strong{display:block;font-size:14.5px;margin-bottom:4px}
.pp-choice small{display:block;color:var(--muted);font-size:12.5px;line-height:1.45}
.pp-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}
.pp-check{display:flex;align-items:flex-start;gap:9px;border:1px solid var(--line);border-radius:11px;padding:12px;background:#fff;cursor:pointer;font-size:13.5px;line-height:1.4}
.pp-check:hover{border-color:#9bb5ab}
.pp-check.is-on{border-color:var(--accent);background:var(--accent-soft)}
.pp-check input{accent-color:var(--accent);margin:2px 0 0;flex:0 0 auto}
.pp-check:focus-within{outline:2px solid var(--accent);outline-offset:2px}
.pp-notsure{display:flex;align-items:flex-start;gap:9px;margin:4px 0 0;padding:12px;border:1px dashed #b9c6c0;border-radius:11px;background:#fafbf9;font-size:13.5px;cursor:pointer;line-height:1.45}
.pp-notsure input{accent-color:var(--accent);margin:2px 0 0;flex:0 0 auto}
.pp-actions{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-top:24px;padding-top:18px;border-top:1px solid #eceeeb}
.pp-actions-end{justify-content:flex-end}
.pp-btn{border:0;border-radius:10px;background:var(--accent);color:#fff;padding:12px 19px;font:inherit;font-weight:700;cursor:pointer}
.pp-btn:hover{background:#17493a}
.pp-btn:disabled{opacity:.42;cursor:not-allowed}
.pp-btn:focus-visible,.pp-btn-ghost:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.pp-btn-ghost{background:none;border:1px solid var(--line);border-radius:10px;color:var(--ink);padding:11px 16px;font:inherit;cursor:pointer}
.pp-btn-ghost:hover{background:#f3f6f4}
.pp-summary{margin:0 0 20px;border:1px solid var(--line);border-radius:13px;overflow:hidden;background:#fafbf9}
.pp-summary-row{display:grid;grid-template-columns:150px minmax(0,1fr);gap:14px;padding:12px 15px;border-top:1px solid var(--line)}
.pp-summary-row:first-child{border-top:0}
.pp-summary dt{color:var(--muted);font-size:11.5px;text-transform:uppercase;letter-spacing:.09em;font-weight:700;padding-top:2px}
.pp-summary dd{margin:0;font-size:14px;line-height:1.5}
.pp-ask{border:1px solid #c9d7d1;background:#f3f8f5;border-radius:14px;padding:18px 19px;margin-bottom:20px}
.pp-ask h3{font-family:"Cormorant Garamond",Georgia,serif;font-weight:500;font-size:21px;margin:0 0 7px;line-height:1.2}
.pp-ask p{margin:0;font-size:13.5px;color:#415049;line-height:1.6;max-width:62ch}
.pp-form{margin-bottom:4px}
.pp-foot{padding:22px 0 0;text-align:center;color:var(--muted);font-size:12px;line-height:1.6}
.pp-foot p{margin:0 0 4px}
/* THE FORM OWNS THE BOTTOM OF THE SCREEN (GhlForm rule 4). GhlForm sets
   data-gg-form-visible on <html> while a form is on screen; each page stands
   its own fixed furniture down off that attribute. Measured here on a 390x844
   viewport before this rule existed: the RootLogic FAB (#effvit-cl-widget,
   z-index 999990, 64x64 at top 762) overlapped the bottom 70px of the form
   iframe — the band the Submit button sits in. Same line as
   hardie-estimate.css, hardie-estimate-v2.css and james-hardie.css. */
html[data-gg-form-visible="1"] #effvit-cl-widget{display:none!important}
@media(max-width:620px){
  .pp{padding:14px 13px 44px}
  .pp-card{padding:19px}
  .pp-choices,.pp-grid{grid-template-columns:1fr}
  .pp-attach{grid-template-columns:104px minmax(0,1fr);gap:11px}
  .pp-attach-thumb{height:74px}
  .pp-summary-row{grid-template-columns:1fr;gap:3px}
  .pp-actions{gap:10px}
  .pp-btn,.pp-btn-ghost{flex:1 1 auto;text-align:center}
}
@media(prefers-reduced-motion:reduce){
  .pp-progress>span{transition:none}
  .pp-btn,.pp-btn-ghost,.pp-check,.pp-choice{transition:none}
  .pp-choice:hover{transform:none}
}
    `}</style>
  )
}
