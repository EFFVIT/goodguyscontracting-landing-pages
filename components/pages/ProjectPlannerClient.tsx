'use client'

import type { CSSProperties } from 'react'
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
  roofScope: string
  roofReason: string
  skylights: string
  solarPanels: string
  sidingScope: string
  timing: string
  priorities: string[]
  notSure: boolean
}

const EMPTY_ANSWERS: Answers = {
  project: '',
  roofScope: '',
  roofReason: '',
  skylights: '',
  solarPanels: '',
  sidingScope: '',
  timing: '',
  priorities: [],
  notSure: false,
}

const PROJECTS = [
  { v: 'Roofing', d: 'The roof on the house \u2014 a full replacement or a repair.' },
  { v: 'Siding', d: 'The exterior of the house \u2014 a full replacement or a repair.' },
]

// ─────────────────────────────────────────────────────────────────────────────
// CLIENT FEEDBACK, 2026-12-03. Dave Ferraro forwarded two reviews of this page
// and the structure below is what they asked for. Recorded here because the
// option lists look arbitrary without it.
//
// REMOVED, and each removal was a deliberate call rather than a trim:
//   · 'Possible storm damage' — Jake Meier: a storm branch "sets the precedent
//     that this is an insurance claim and we work with insurance to handle
//     project." Storm work now arrives through roofing or siding like any
//     other job. Nothing on this page mentions insurance.
//   · 'Roof or siding repair' — Brogan Rivera: "why do we need a section on
//     roof or siding repair when we can ask in siding and roofing section."
//     Repair is now a SCOPE answer inside each trade.
//   · 'Planning ahead' — Brogan: not worth a branch. Someone still researching
//     answers 'No timeline' on the timing step.
//
// Approved by Joe 2026-12-07. Both removals narrow the funnel on purpose: a
// visitor who wants BOTH roof and siding now has to pick one, which is the
// one thing the client's own option list does not cover.
// ─────────────────────────────────────────────────────────────────────────────

// Brogan's roofing list verbatim: "Full roof, Repair, and 'I'm not sure' are
// the only options that matter". Single-select, because the whole roof and one
// area are mutually exclusive answers.
//
// Jake asked for "areas included: need full house" — the full-house answer is
// the first option here rather than a six-box checklist of roof areas, which
// is what this step used to be.
const ROOF_SCOPE = ['The whole roof', 'A repair to one area', 'I\u2019m not sure yet']

// Jake: "lets add a reason why they think they need a roof replacement (Age,
// missing shingles, leak)". This is the answer that decides which estimator
// goes and how fast, so it is asked before skylights and solar.
const ROOF_REASON = [
  'The roof is getting old',
  'Shingles are missing or lifted',
  'There is a leak',
  'Something else',
]

// Jake: "do you have skylights?" and "do you have solar panels?". Both change
// the scope of a roof job materially — a solar array has to come off and go
// back on by someone else — and neither is visible in a Street View frame.
const YES_NO_UNSURE = ['Yes', 'No', 'I\u2019m not sure']

// Brogan's siding list verbatim: "Entire Home, Garage, Repair, and 'I'm not
// sure' seem to be the only relevant options."
const SIDING_SCOPE = [
  'The whole house',
  'The garage',
  'A repair to one area',
  'I\u2019m not sure yet',
]

// 'As soon as possible' is Jake's "need an ASAP button". It leads the list so
// it is the first thing read, and it is a timing answer rather than a separate
// control: one question, one place the urgency is recorded.
const TIMING = [
  'As soon as possible',
  'Within a couple of months',
  'Later this year',
  'Next year',
  'No timeline \u2014 just gathering information',
]

const PRIORITIES = [
  'Longest lifespan',
  'Best appearance',
  'Lowest maintenance',
  'Storm and wind resistance',
  'Energy efficiency',
  'Financing available',
]

// Step labels for the breadcrumb. SIX steps, not the mockup's eight: cards
// 04, 05 and 06 of the reference are mutually exclusive branches (storm,
// repair, areas) and can never appear in the same run, so they collapse into
// one "Project details" step whose content depends on the chosen project.
const STEP_LABELS = [
  'Your property',
  'Confirm your home',
  'Project type',
  'Project details',
  'Your timing',
  'Request an estimate',
]

// Left-column editorial copy, one per step. The reference pairs every card
// with a sentence that explains WHY the question is being asked; that pairing
// is the design, so it lives next to the labels rather than inline in JSX.
// Left-column editorial copy, lifted verbatim from the design package's
// data-title / data-copy on each slide.
const STORY: Array<{ h: string; p: string }> = [
  {
    h: 'A good project starts with a good conversation.',
    p: 'Tell us where the work is. We\u2019ll get the right person looking at the right house, then put a clear written estimate together.',
  },
  {
    h: 'First, make sure we have the right house.',
    p: 'We\u2019ll use the address to help our estimator arrive prepared. Here\u2019s the Street View match we found.',
  },
  {
    h: 'Roof or siding?',
    p: 'Most people come to us for one part of the exterior. If you\u2019re not sure yet, that\u2019s fine too.',
  },
  {
    h: 'The more we know, the better we can prepare.',
    p: 'A rough idea is enough. This helps us bring the right person and equipment.',
  },
  {
    h: 'Tell us what matters most to your household.',
    p: 'There\u2019s no wrong answer. We\u2019ll use this to guide the conversation and the estimate.',
  },
  {
    h: 'Here\u2019s what we\u2019ll bring to the visit.',
    p: 'We\u2019ll review the project details before we call. No price guessed from a web form, just an in-person look and a written estimate.',
  },
]

// The card kicker (.stage in the package) for each step. Step 3 is branch
// dependent, so it resolves from the chosen project at render time.
const STAGES = [
  'Good Guys project planner',
  'Confirm the property',
  'Tell us about the work',
  '',
  'Your timing',
  'Request your estimate',
]

function detailStage(project: string): string {
  return project === 'Siding' ? 'About the siding' : 'About the roof'
}

// THE PHONE NUMBER ON THIS PAGE MUST STAY 631-840-6299.
//
// The design package ships (631) 612-6695, which is correct for
// goodguyscontracting.com and WRONG here. Every page on this subdomain renders
// 631-840-6299 because that string is DniSwap's DEFAULT_DIGITS: on a paid
// session DniSwap leases a tracking number and rewrites every occurrence of
// those exact digits, so an inbound call maps back to the click id. A number
// it does not recognize is silently left alone, and the call arrives with no
// attribution at all - no error, no warning, just a lead nobody can trace.
// Same constraint is documented in hardie-estimate and hardie-estimate-v2.
const PHONE_DISPLAY = '(631) 840-6299'
const PHONE_HREF = 'tel:+16318406299'

// Opening-step photograph. Only used BEFORE a home is confirmed; from the
// confirmation step onward the anchor image is the visitor's own Street View
// frame, which is the real version of what the reference package mocked up as
// a static confirmed-home.webp.
const INTRO_PHOTO = '/img/project-planner/intro-home.jpg'

// Full-bleed stage photograph per step. v2 of the design drops the left-column
// thumbnail entirely (.project-image is display:none in its stylesheet) and
// makes the photo the PAGE BACKGROUND behind the editorial copy, under a dark
// scrim. Step 1 is the one that is not a stock frame: it shows the visitor's
// own Street View, which is the same URL already fetched for the card, so it
// is a cache hit rather than a second billed request.
const STAGE_PHOTOS = [
  INTRO_PHOTO,
  INTRO_PHOTO,
  '/img/project-planner/stage-roof-aerial.jpg',
  '/img/project-planner/stage-exterior.jpg',
  '/img/project-planner/stage-exterior.jpg',
  '/img/project-planner/stage-roof-aerial.jpg',
]
const LOGO = '/img/hardie-estimate/gg-logo-ink.webp'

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
  // Visitor asked to type the address rather than pick a suggestion.
  const [manual, setManual] = useState(false)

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
  //
  // Skipped on FIRST paint. A programmatic focus() satisfies :focus-visible,
  // so focusing on mount drew an orange ring around the opening heading for
  // every visitor, which reads as an input field rather than a focus cue.
  // Nobody has navigated yet on first paint, so there is nothing to announce.
  // Arrow-key navigation, as the package has it. Back always works; forward
  // only where the step's own gate is already satisfied, so the keyboard can
  // never skip a required answer that a click could not.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (t.closest('input,textarea,select,gmp-place-autocomplete') || t.isContentEditable)) return
      if (e.key === 'ArrowLeft' && step > 0) go(-1)
      if (e.key === 'ArrowRight') {
        if (step === 1 && confirmed) setStep(2)
        else if (step === 3 && branchReady) go(1)
        else if (step === 4) go(1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const firstPaint = useRef(true)
  useEffect(() => {
    if (firstPaint.current) {
      firstPaint.current = false
      return
    }
    headingRef.current?.focus()
  }, [step])

  const restart = () => {
    setConfirmed(null)
    setPano({ state: 'idle' })
    setStep(0)
  }

  // 'priorities' is the only multi-answer field left. It stays keyed rather
  // than hardcoded so a second checkbox group costs one union member.
  const toggle = (key: 'priorities', v: string) =>
    setAnswers((a) => ({
      ...a,
      [key]: a[key].includes(v) ? a[key].filter((x) => x !== v) : [...a[key], v],
    }))

  // Every surviving project type has a detail step, so the step list is fixed
  // and the counter reads "of 6" from the first screen to the last.
  //
  // It was variable until 2026-12-03, because 'Planning ahead' asked nothing
  // branch-specific and its detail card would have been an empty screen. That
  // project type was removed at the client's request, which removed the only
  // reason this was ever conditional. Everything that counts or navigates
  // still reads THIS array rather than a hardcoded 0-5, so a future branch
  // that skips a step cannot desynchronise the counter from the screens.
  const visibleSteps = [0, 1, 2, 3, 4, 5]
  const positionOf = (s: number) => Math.max(0, visibleSteps.indexOf(s))
  const go = (dir: 1 | -1) => {
    const i = positionOf(step) + dir
    const next = visibleSteps[Math.min(Math.max(i, 0), visibleSteps.length - 1)]
    setStep(next)
  }

  // Detail step is complete when the branch's own required answer is given, or
  // when the visitor has said they are not sure. "Not sure" is always a valid
  // answer on this page; nobody is blocked for not knowing their roof.
  //
  // Timing is NOT checked here any more. It moved to its own step, matching
  // the reference's card 07, so requiring it on the detail step would gate a
  // screen on an answer the visitor has not been asked for yet.
  // Only SCOPE gates the step. The reason, skylights and solar questions are
  // deliberately optional: they were added to help the estimator, and gating a
  // visit on them would cost leads to buy detail. A visitor who answers scope
  // and nothing else still gets an inspection.
  const branchReady = (() => {
    if (answers.notSure) return true
    switch (answers.project) {
      case 'Roofing':
        return !!answers.roofScope
      case 'Siding':
        return !!answers.sidingScope
      default:
        return false
    }
  })()

  const summaryLines = (() => {
    const out: Array<[string, string]> = []
    if (confirmed) out.push(['Property', confirmed.formattedAddress])
    if (answers.project) out.push(['Project', answers.project])
    if (answers.notSure) out.push(['Detail', 'Not sure yet — wants an inspection to find out'])
    if (answers.roofScope) out.push(['Roof', answers.roofScope])
    if (answers.roofReason) out.push(['Why now', answers.roofReason])
    if (answers.skylights) out.push(['Skylights', answers.skylights])
    if (answers.solarPanels) out.push(['Solar panels', answers.solarPanels])
    if (answers.sidingScope) out.push(['Siding', answers.sidingScope])
    if (answers.timing) out.push(['Timing', answers.timing])
    if (answers.priorities.length) out.push(['Priorities', answers.priorities.join(', ')])
    return out
  })()

  const pos = positionOf(step)
  const total = visibleSteps.length
  const pad = (n: number) => String(n).padStart(2, '0')

  // The stage photograph sits behind everything as the page background.
  // Once a home is confirmed, step 1 shows the visitor's OWN Street View
  // frame; every other step uses a Good Guys photograph. Naming those as our
  // work is honest precisely because they ARE our work - which is why the
  // visitor's own house never carries one of those captions.
  const stagePhoto =
    step === 1 && pano.state === 'found' ? pano.imageUrl : STAGE_PHOTOS[step]

  return (
    <main
      className="pp"
      style={{ ['--stage-image' as string]: `url(${stagePhoto})` } as CSSProperties}
    >
      <PlannerStyles />

      <header className="pp-nav">
        {/* Site navigation as the package ships it. Links point at the main
            WordPress site, which is where those sections actually live. */}
        <nav className="pp-nav-side" aria-label="Main">
          <a href="https://goodguyscontracting.com/james-hardie/">James Hardie</a>
          <a href="https://goodguyscontracting.com/services/">Services</a>
          <a href="https://goodguyscontracting.com/blog/">Learn</a>
        </nav>
        {/* Ink logo, not the white one. Every other logo asset in this repo is
            white artwork, which renders as nothing at all on this white bar. */}
        <a className="pp-nav-brand" href="https://goodguyscontracting.com/">
          <img src={LOGO} alt="Good Guys Contracting" />
        </a>
        <nav className="pp-nav-side pp-nav-right" aria-label="Secondary">
          <a href="https://goodguyscontracting.com/about/">About</a>
          <a href="https://goodguyscontracting.com/galleries/">Galleries</a>
          <a href="https://goodguyscontracting.com/blog/">Blog</a>
          <a href={PHONE_HREF}>Contact</a>
        </nav>
      </header>

      <div className="pp-bar">
        <p className="pp-crumb">
          <span className="pp-crumb-root">Project planner</span>
          <span className="pp-crumb-sep">/</span>
          <span>
            Step {pos + 1} of {total} · {STEP_LABELS[step]}
          </span>
        </p>
        <div className="pp-rail" role="presentation">
          <span style={{ transform: `scaleX(${(pos + 1) / total})` }} />
        </div>
        <p className="pp-noob">No obligation</p>
      </div>

      <p id={announceId} aria-live="polite" className="pp-sr">
        Step {pos + 1} of {total}. {STEP_LABELS[step]}.
      </p>

      <div className="pp-grid">
        <aside className="pp-left">
          <p className="pp-eyebrow">
            <i aria-hidden="true" />
            Roofing · Siding · Long Island
          </p>
          <h1 className="pp-h1">{STORY[step].h}</h1>
          <p className="pp-lede">{STORY[step].p}</p>

          <ul className="pp-ticks">
            <li>Family-owned Long Island team</li>
            <li>Licensed &amp; insured</li>
          </ul>
          <p className="pp-call">
            Prefer to talk? <a href={PHONE_HREF}>{PHONE_DISPLAY}</a>
          </p>
        </aside>

      <section className="pp-card">
        <div className="pp-card-head">
          <span className="pp-kicker">
            {step === 3 ? detailStage(answers.project) : STAGES[step]}
          </span>
          <span className="pp-count">
            {pad(pos + 1)} / {pad(total)}
          </span>
        </div>
        {/* ── Step 0 · address ─────────────────────────────────────────── */}
        {/* ── Step 0 · address (package slide 01) ───────────────────── */}
        {step === 0 && (
          <div>
            <h2 className="pp-h2" tabIndex={-1} ref={headingRef}>
              Where&rsquo;s the project?
            </h2>
            <p className="pp-sub">
              Start with the address. We&rsquo;ll bring up a photo so you can make sure
              we&rsquo;ve got the right home.
            </p>

            <label className="pp-label" htmlFor={manual ? typedId : 'planner-address'}>
              Project address
            </label>

            {manual || mapsState === 'off' || mapsState === 'failed' ? (
              <input
                id={typedId}
                className="pp-input pp-input-block"
                autoComplete="street-address"
                placeholder="Street address, city, ZIP code"
                value={typedAddress}
                onChange={(e) => setTypedAddress(e.target.value)}
                autoFocus={manual}
              />
            ) : (
              <>
                {/* The Google element is mounted imperatively into pp-ac-slot.
                    That slot is rendered with NO React children on purpose:
                    calling replaceChildren() on a node React also populates
                    makes React lose track of its own child, and the next
                    render dies with "removeChild ... not a child of this
                    node", which leaves the step frozen. The loading input is a
                    SIBLING of the slot, never a child of it. */}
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
              </>
            )}

            {incomplete ? (
              <p className="pp-note pp-note-flag" role="status">
                That matched the street rather than a specific house &mdash; we got
                &ldquo;{incomplete}&rdquo;. Add the house number and pick the suggestion that
                shows it, so the estimator knows which property to visit.
              </p>
            ) : (
              <p className="pp-note">
                {manual || mapsState === 'off' || mapsState === 'failed'
                  ? 'Include the house number. We’ll confirm the address with you before anyone comes out.'
                  : 'Choose the matching address from the list. You can change it if we find the wrong house.'}
              </p>
            )}

            {/* THE BUTTON MUST NEVER DEAD-END.
                Picking a suggestion already advances on its own, so this is the
                path for everyone the suggestion list cannot serve: the daily
                Autocomplete quota is spent, the network blipped, or Google has
                no record of a new-construction address. Before this existed the
                card had no action at all, so a visitor whose lookup returned
                nothing was simply stuck looking at a dead search box - which is
                exactly what happened on the live page on 2026-12-02 after QA
                exhausted the quota.

                One click always moves forward: it switches to typing if the
                lookup has not produced an address, and accepts what was typed
                once there is enough of it. */}
            <div className="pp-btnrow">
              <span className="pp-subfoot">Good Guys Contracting · Long Island</span>
              <button
                className="pp-btn"
                onClick={() => {
                  if (!manual) {
                    setManual(true)
                    return
                  }
                  const typed = typedAddress.trim()
                  if (typed.length < 8) return
                  setConfirmed({
                    formattedAddress: typed,
                    location: { lat: 0, lng: 0 },
                    inServiceArea: true,
                  })
                  setPano({ state: 'none' })
                  setStep(1)
                }}
              >
                Find my home <span className="pp-arr">&rarr;</span>
              </button>
            </div>
          </div>
        )}

        {step === 1 && confirmed && (
          <div>
            <h2 className="pp-h2" tabIndex={-1} ref={headingRef}>
              Is this the right house?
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
                <span className="pp-arr">&larr;</span> Change address
              </button>
              {/* Confirming advances on its own. The prompt is explicit that there
                  is no second Continue button to press after answering a yes/no. */}
              <button className="pp-btn" onClick={() => setStep(2)}>
                {pano.state === 'found' ? "Yes, that's the one" : 'Continue without a photo'}{' '}
                <span className="pp-arr">&rarr;</span>
              </button>
            </div>
          </div>
        )}

        {/* ── Step 2 · what brings you here ───────────────────────────── */}
        {step === 2 && confirmed && (
          <div>
            <HomeAttachment confirmed={confirmed} pano={pano} />
            <h2 className="pp-h2" tabIndex={-1} ref={headingRef}>
              What are you looking to do?
            </h2>
            <p className="pp-sub">
              Pick the closest fit. We can sort out the details when we visit.
            </p>

            <fieldset className="pp-fieldset">
              <legend className="pp-sr">What are you looking to do?</legend>
              <div className="pp-choices">
                {PROJECTS.map((p) => (
                  <button
                    key={p.v}
                    type="button"
                    aria-pressed={answers.project === p.v}
                    className={`pp-choice${answers.project === p.v ? ' is-on' : ''}`}
                    onClick={() => {
                      setAnswers({ ...EMPTY_ANSWERS, project: p.v })
                      // Both project types have a detail step, so this is a
                      // plain advance. It stays explicit rather than go(1)
                      // because the answer state has just been reset and the
                      // destination is the same for every option here.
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
                <span className="pp-arr">&larr;</span> Back
              </button>
            </div>
          </div>
        )}

        {/* ── Step 3 · branch detail ──────────────────────────────────── */}
        {step === 3 && confirmed && (
          <div>
            <HomeAttachment confirmed={confirmed} pano={pano} />
            <h2 className="pp-h2" tabIndex={-1} ref={headingRef}>
              {answers.project === 'Roofing' && 'What does the roof need?'}
              {answers.project === 'Siding' && 'What does the siding need?'}
            </h2>
            <p className="pp-sub">
              A rough answer is fine. Nobody is held to it, and we will confirm
              the scope when we are at the house.
            </p>

            {answers.project === 'Roofing' && (
              <>
                <RadioGroup
                  legend="Is it the whole roof, or one area?"
                  options={ROOF_SCOPE}
                  value={answers.roofScope}
                  onPick={(v) => setAnswers((a) => ({ ...a, roofScope: v }))}
                />
                <RadioGroup
                  legend="What made you start looking at the roof?"
                  options={ROOF_REASON}
                  value={answers.roofReason}
                  onPick={(v) => setAnswers((a) => ({ ...a, roofReason: v }))}
                />
                <RadioGroup
                  legend="Does the house have skylights?"
                  options={YES_NO_UNSURE}
                  value={answers.skylights}
                  onPick={(v) => setAnswers((a) => ({ ...a, skylights: v }))}
                />
                <RadioGroup
                  legend="Does the house have solar panels?"
                  options={YES_NO_UNSURE}
                  value={answers.solarPanels}
                  onPick={(v) => setAnswers((a) => ({ ...a, solarPanels: v }))}
                />
              </>
            )}

            {answers.project === 'Siding' && (
              <RadioGroup
                legend="Is it the whole house, or one area?"
                options={SIDING_SCOPE}
                value={answers.sidingScope}
                onPick={(v) => setAnswers((a) => ({ ...a, sidingScope: v }))}
              />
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
              <button className="pp-btn-ghost" onClick={() => go(-1)}>
                <span className="pp-arr">&larr;</span> Back
              </button>
              <button className="pp-btn" disabled={!branchReady} onClick={() => go(1)}>
                Continue <span className="pp-arr">&rarr;</span>
              </button>
            </div>
          </div>
        )}

        {/* ── Step 4 · timing and priorities ──────────────────────────
            Reference card 07. Asked of EVERY path now, not just the
            planning-ahead branch where these two questions used to live. */}
        {step === 4 && confirmed && (
          <div>
            <HomeAttachment confirmed={confirmed} pano={pano} />
            <h2 className="pp-h2" tabIndex={-1} ref={headingRef}>
              When would you like this done?
            </h2>
            <p className="pp-sub">
              Rough answers are fine, and nothing here is a commitment. Pick
              the closest and we will work around you.
            </p>

            <RadioGroup
              legend="When would you like the work done?"
              options={TIMING}
              value={answers.timing}
              onPick={(v) => setAnswers((a) => ({ ...a, timing: v }))}
            />
            <CheckGroup
              legend="What matters most to you? Pick any that apply."
              options={PRIORITIES}
              selected={answers.priorities}
              onToggle={(v) => toggle('priorities', v)}
            />

            <div className="pp-actions">
              <button className="pp-btn-ghost" onClick={() => go(-1)}>
                Back
              </button>
              {/* Deliberately NOT gated. Timing and priorities are useful, not
                  required; a visitor who skips them still gets a visit. */}
              <button className="pp-btn" onClick={() => go(1)}>
                Review my project <span className="pp-arr">&rarr;</span>
              </button>
            </div>
          </div>
        )}

        {/* ── Step 5 · summary + estimate request ─────────────────────── */}
        {step === 5 && confirmed && (
          <div>
            <HomeAttachment confirmed={confirmed} pano={pano} />
            <h2 className="pp-h2" tabIndex={-1} ref={headingRef}>
              Let&rsquo;s arrange a visit.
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
              <button className="pp-btn-ghost" onClick={() => go(-1)}>
                Back
              </button>
            </div>
          </div>
        )}
        <div className="pp-sig">
          <span>
            <strong>Good Guys Contracting</strong> · Licensed &amp; insured · Nassau &amp; Suffolk
          </span>
          <a href={PHONE_HREF}>
            Need help? <strong>{PHONE_DISPLAY}</strong>
          </a>
        </div>
      </section>
      </div>

      <footer className="pp-foot">
        <p className="pp-foot-hint">
          <span className="pp-keycap" aria-hidden="true">&larr;</span>
          <span className="pp-keycap" aria-hidden="true">&rarr;</span>
          <span>to move between steps</span>
        </p>
        <div className="pp-dots" role="presentation">
          {visibleSteps.map((s, i) => (
            <i key={s} className={i === pos ? 'on' : i < pos ? 'done' : ''} />
          ))}
        </div>
        <p className="pp-foot-count">
          {pad(pos + 1)} / {pad(total)}
        </p>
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
      {/* pp-grid2, NOT pp-grid. pp-grid is the PAGE's two-column editorial
          layout; reusing that name here put every option group into a
          1fr/460px split with page-sized gaps inside the card. */}
      <div className="pp-grid2">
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
      {/* pp-grid2, NOT pp-grid. pp-grid is the PAGE's two-column editorial
          layout; reusing that name here put every option group into a
          1fr/460px split with page-sized gaps inside the card. */}
      <div className="pp-grid2">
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
/* DARK-MODE DEFENCE. The card and every control on it are a light design, but
   the page never SAID so, and a browser defaults to "whatever the OS wants".
   On a visitor whose OS is in dark mode Chrome then draws every UA-rendered
   surface dark: native checkbox and radio fills, the caret, selection colors.

   Google's <gmp-place-autocomplete> is the worst case and the reason this rule
   exists. It declares color-scheme: light dark ON ITSELF, so on a dark-mode
   visitor it rendered as a solid black bar (rgb(19,19,20), white text) sitting
   on the card, with the suggestion dropdown to match. Because the element sets
   the property on itself, declaring it on :root does NOT reach it -- measured
   on the live page 2026-12-02, root-level had no effect and the element-level
   rule fixed it immediately. So it needs its own rule; do not delete the
   second line thinking the first covers it.

   Invisible in local QA because Playwright defaults to a LIGHT color scheme,
   so the test browser was not the browser a visitor uses. */
:root{color-scheme:light}
gmp-place-autocomplete{color-scheme:light}

/* v2 palette. The redesign moves off v1's charcoal-and-orange to a warm
   stone ground with a gold accent and a deep navy primary button. Tokens are
   the ones the package's own override block resolves to, not v1's. */
.pp{
  --ink:#191917;--gray:#686761;--line:#dedbd4;--paper:#f7f5f0;--white:#fff;
  --gold:#9b8357;--gold-deep:#87734e;--gold-soft:#f2efe8;--rail:#b39a64;
  --navy:#162a33;--navy-hover:#203842;
  --display:"Cormorant Garamond",Georgia,serif;
  --body:Lato,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
  position:relative;isolation:isolate;min-height:100vh;
  background:#f1eee8;color:var(--ink);font-family:var(--body);
  display:flex;flex-direction:column
}
/* THE STAGE PHOTOGRAPH. A pseudo-element rather than a background on .pp so
   the scrim and the image scroll as one and nothing in the card can inherit
   them. --stage-image is set per step from the component. */
.pp::before{
  content:"";position:fixed;inset:0;z-index:-1;
  background-image:linear-gradient(180deg,rgba(7,13,17,.57),rgba(7,13,17,.72)),var(--stage-image);
  background-size:cover;background-position:center 45%;background-repeat:no-repeat
}
.pp *{box-sizing:border-box}
.pp-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}

/* ── top bar ─────────────────────────────────────────────────────────── */
.pp-nav{background:var(--white);display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:18px;padding:12px 28px}
.pp-nav-side{display:flex;align-items:center;gap:26px}
.pp-nav-right{justify-content:flex-end}
.pp-nav-side a{color:var(--ink);text-decoration:none;font-size:13.5px;letter-spacing:.01em;white-space:nowrap}
.pp-nav-side a:hover{color:var(--gold-deep)}
.pp-nav-brand{justify-self:center;display:block;line-height:0}
.pp-nav-brand img{height:56px;width:auto;display:block}

.pp-bar{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:18px;padding:18px 28px 0}
.pp-crumb{margin:0;font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:rgba(255,255,255,.85);display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.pp-crumb-root{font-weight:900;color:var(--white)}
.pp-crumb-sep{color:rgba(255,255,255,.45)}
.pp-rail{width:min(310px,30vw);height:2px;background:rgba(255,255,255,.34);border-radius:0;overflow:hidden}
/* scaleX, not width: animating width re-lays-out the bar every frame. */
.pp-rail>span{display:block;height:100%;width:100%;background:var(--rail);transform-origin:left;transition:transform .25s ease}
.pp-noob{margin:0;justify-self:end;font-size:12px;letter-spacing:.02em;color:rgba(255,255,255,.77)}

/* ── two-column body ─────────────────────────────────────────────────── */
.pp-grid{display:grid;grid-template-columns:minmax(0,.9fr) minmax(0,440px);gap:clamp(24px,5vw,64px);align-items:center;padding:clamp(24px,5vh,56px) 28px 30px;max-width:1360px;margin:0 auto;flex:1}
.pp-left{min-width:0;padding-top:8px}
.pp-eyebrow{display:flex;align-items:center;gap:10px;margin:0 0 14px;font-size:11px;font-weight:900;letter-spacing:.16em;text-transform:uppercase;color:rgba(255,255,255,.91)}
.pp-eyebrow i{display:block;width:26px;height:2px;background:var(--rail)}
.pp-h1{font-family:var(--display);font-weight:500;font-size:clamp(34px,4.6vw,58px);line-height:1.04;letter-spacing:-.015em;margin:0 0 16px;color:#fff;text-shadow:0 2px 22px rgba(0,0,0,.22)}
.pp-lede{margin:0 0 22px;color:rgba(255,255,255,.88);font-size:15px;line-height:1.6;max-width:46ch;text-shadow:0 1px 14px rgba(0,0,0,.22)}
.pp-anchor{margin:0 0 18px;position:relative;max-width:420px;border-radius:2px;overflow:hidden;background:#3a3a3a}
.pp-anchor img{display:block;width:100%;aspect-ratio:16/10;object-fit:cover}
.pp-anchor figcaption{position:absolute;left:0;bottom:0;right:0;padding:10px 12px;font-size:10.5px;font-weight:900;letter-spacing:.14em;text-transform:uppercase;color:#fff;background:linear-gradient(to top,rgba(0,0,0,.62),rgba(0,0,0,0))}
.pp-ticks{list-style:none;margin:0 0 12px;padding:0;display:flex;flex-wrap:wrap;gap:18px;font-size:12.5px;color:rgba(255,255,255,.86)}
.pp-ticks li::before{content:"✓";color:var(--rail);font-weight:900;margin-right:7px}
.pp-call{margin:0;font-size:13px;color:rgba(255,255,255,.82)}
.pp-call a{color:var(--white);font-weight:900;text-decoration:none}

/* ── the card ────────────────────────────────────────────────────────── */
.pp-card{background:var(--white);color:var(--ink);border-radius:0;padding:30px 34px 24px;box-shadow:0 12px 36px rgba(0,0,0,.2);min-width:0;display:flex;flex-direction:column}
.pp-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:15px;border-bottom:1px solid #e7e4de;margin-bottom:20px}
.pp-kicker{font-size:10.5px;font-weight:900;letter-spacing:.15em;text-transform:uppercase;color:#272722}
.pp-count{font-size:11px;font-weight:900;letter-spacing:.1em;color:var(--gold)}
.pp-h2{font-family:var(--display);font-weight:500;font-size:clamp(25px,2.9vw,33px);line-height:1.12;letter-spacing:-.015em;margin:0 0 8px;color:var(--ink)}
.pp-h2:focus{outline:none}
/* Inline-block so the focus ring hugs the words instead of drawing a
   full-width box that reads as an input field. */
.pp-h2:focus-visible{outline:2px solid var(--gold-deep);outline-offset:3px;border-radius:3px;display:inline-block}
.pp-sub{margin:0 0 18px;color:var(--gray);font-size:13.5px;line-height:1.55}
.pp-label{display:block;font-weight:900;font-size:10.5px;letter-spacing:.12em;text-transform:uppercase;margin-bottom:7px;color:var(--ink)}
.pp-input{border:1px solid var(--line);border-radius:2px;padding:13px;font:inherit;background:var(--white);color:var(--ink)}
.pp-input-block{display:block;width:100%}
.pp-input:focus-visible{outline:2px solid var(--gold-deep);outline-offset:1px}
.pp-ac{min-height:48px}
.pp-ac gmp-place-autocomplete{width:100%;display:block}
.pp-note{font-size:12px;color:var(--gray);margin:9px 0 0;line-height:1.5}
.pp-note-flag{border:1px solid #ddd0b4;background:var(--gold-soft);color:#6b5527;padding:11px 13px;border-radius:2px;margin-top:13px;font-size:12.5px;line-height:1.5}

.pp-linkbtn{background:none;border:0;padding:0;font:inherit;font-size:12px;color:var(--gold-deep);text-decoration:underline;cursor:pointer}
.pp-linkbtn:focus-visible{outline:2px solid var(--gold-deep);outline-offset:2px;border-radius:2px}
.pp-manual{margin-top:14px;padding-top:14px;border-top:1px solid var(--line)}

.pp-photo-card{margin:0 0 16px;border:1px solid var(--line);border-radius:2px;overflow:hidden}
.pp-photo{display:block;width:100%;aspect-ratio:8/5;object-fit:cover}
.pp-photo-ph{min-height:150px;display:grid;place-items:center;text-align:center;padding:26px;color:var(--gray);background:var(--paper)}
/* Target the ELEMENTS, not invented class names. The markup here is a bare
   <b> and <span> inside a div; a rule written against .pp-photo-addr /
   .pp-photo-src matches nothing, both stay inline, and the address runs
   straight into the copyright as "...NY 11757, USA(c) 2026 Google". */
.pp-photo-meta{padding:10px 12px;border-top:1px solid var(--line);background:var(--paper)}
.pp-photo-meta b{display:block;font-weight:900;font-size:12.5px;line-height:1.35}
.pp-photo-meta span{display:block;color:var(--gray);font-size:11px;margin-top:3px}
.pp-photo-ph b{display:block;font-weight:900;font-size:13px;margin-bottom:6px}
.pp-photo-ph span{display:block;font-size:12px;line-height:1.5}

.pp-fieldset{border:0;padding:0;margin:0 0 16px}
.pp-legend{font-weight:900;font-size:10.5px;letter-spacing:.12em;text-transform:uppercase;margin-bottom:9px;color:var(--ink)}
.pp-choices{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:9px}
.pp-choice{text-align:left;background:var(--white);border:1px solid var(--line);border-radius:2px;padding:12px 13px;cursor:pointer;font:inherit;color:var(--ink);transition:border-color .14s ease,background .14s ease}
.pp-choice strong{display:block;font-size:13.5px;font-weight:700}
.pp-choice small{display:block;color:var(--gray);font-size:11.5px;margin-top:2px;line-height:1.4}
.pp-choice:hover{border-color:#b9b9b9}
.pp-choice.is-on{border-color:var(--gold-deep);background:var(--gold-soft);color:#1c1c19}
.pp-choice:focus-visible{outline:2px solid var(--gold-deep);outline-offset:2px}

.pp-grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:9px}
.pp-check{display:flex;gap:10px;align-items:flex-start;border:1px solid var(--line);border-radius:2px;padding:11px 12px;cursor:pointer;font-size:13px;line-height:1.35}
.pp-check:hover{border-color:#b9b9b9}
.pp-check input{accent-color:var(--gold-deep);margin:2px 0 0;flex:0 0 auto}
.pp-check:has(input:checked){border-color:var(--gold-deep);background:var(--gold-soft)}
.pp-notsure{display:flex;gap:10px;align-items:flex-start;margin:14px 0 0;font-size:13px;color:var(--ink);cursor:pointer;line-height:1.35}
.pp-notsure input{accent-color:var(--gold-deep);margin:2px 0 0;flex:0 0 auto}

.pp-summary{border:1px solid var(--line);border-radius:2px;overflow:hidden;margin:0 0 16px}
.pp-summary div{display:grid;grid-template-columns:minmax(96px,30%) 1fr;gap:12px;padding:10px 13px;font-size:12.5px;border-bottom:1px solid var(--line)}
.pp-summary div:last-child{border-bottom:0}
.pp-summary dt{margin:0;font-weight:900;font-size:10.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--gray)}
.pp-summary dd{margin:0}
.pp-form{margin-bottom:4px}

/* The package's .btnrow: a quiet signature on the left, the primary action on
   the right. Every card carries one, which is the point - before this the
   address card had no action at all and a failed lookup was a dead end. */
.pp-btnrow{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-top:20px;padding-top:16px;border-top:1px solid var(--line);flex-wrap:wrap}
.pp-subfoot{font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--gray)}
.pp-arr{display:inline-block;margin:0 0 0 2px}

.pp-actions{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-top:20px;padding-top:16px;border-top:1px solid var(--line);flex-wrap:wrap}
.pp-actions-end{justify-content:flex-end}
.pp-btn{background:var(--navy);color:#fff;border:1px solid var(--navy);border-radius:2px;padding:13px 20px;font:inherit;font-weight:900;font-size:12px;letter-spacing:.04em;cursor:pointer;display:inline-flex;align-items:center;gap:16px;transition:background .14s ease,border-color .14s ease}
.pp-btn:hover:not(:disabled){background:var(--navy-hover);border-color:var(--navy-hover)}
.pp-btn:disabled{background:#d9d6cf;border-color:#d9d6cf;color:#8d8a83;cursor:not-allowed}
.pp-btn-ghost{background:var(--white);color:#242420;border:1px solid #cbc8c0;border-radius:2px;padding:12px 17px;font:inherit;font-size:12.5px;cursor:pointer}
.pp-btn-ghost:hover{border-color:#b9b9b9}
.pp-btn:focus-visible,.pp-btn-ghost:focus-visible{outline:2px solid var(--gold-deep);outline-offset:2px}

.pp-sig{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-top:16px;padding-top:12px;border-top:1px solid var(--line);font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--gray)}
.pp-sig a{color:var(--gold-deep);text-decoration:none;font-weight:900}

.pp-foot{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:16px;padding:0 28px 34px;max-width:1360px;margin:0 auto}
.pp-foot-hint{margin:0;font-size:11px;color:rgba(255,255,255,.72);letter-spacing:.04em;display:flex;align-items:center;gap:8px}
.pp-foot-count{margin:0;justify-self:end;font-size:11px;font-weight:900;letter-spacing:.1em;color:rgba(255,255,255,.8)}
.pp-keycap{display:inline-grid;place-items:center;min-width:20px;height:20px;padding:0 5px;border:1px solid rgba(255,255,255,.45);border-radius:2px;font-size:11px;line-height:1;color:rgba(255,255,255,.85)}
.pp-dots{display:flex;gap:6px;justify-self:center}
.pp-dots i{width:7px;height:7px;border-radius:99px;background:rgba(255,255,255,.45);display:block;transition:width .2s ease,background .2s ease}
.pp-dots i.done{background:rgba(255,255,255,.7)}
.pp-dots i.on{width:22px;background:var(--rail)}
.pp-foot-meta{margin:0;font-size:11px;color:#a8a8a8;letter-spacing:.06em}

/* The Google autocomplete element is mounted imperatively into this slot.
   Width rule lives on the parent .pp-ac so the slot itself stays an empty
   React-owned node. */
.pp-ac-slot{display:block}

/* Street-view-far warning on the confirm step. */
.pp-warn{margin:9px 0 0;font-size:12px;line-height:1.5;color:#6b5527;background:var(--gold-soft);border:1px solid #ddd0b4;border-radius:2px;padding:10px 12px}

/* Summary rows on the final step (reference card 08). */
.pp-summary-row{display:grid;grid-template-columns:minmax(96px,30%) 1fr;gap:12px;padding:10px 13px;font-size:12.5px;border-bottom:1px solid var(--line)}
.pp-summary-row:last-child{border-bottom:0}
.pp-summary-row dt{margin:0;font-weight:900;font-size:10.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--gray)}
.pp-summary-row dd{margin:0}
.pp-ask{background:var(--paper);border-radius:2px;padding:14px 15px;margin:0 0 16px}
.pp-ask h3{margin:0 0 6px;font-size:13px;font-weight:900}
.pp-ask p{margin:0;font-size:12.5px;color:var(--gray);line-height:1.55}

/* The paper-clipped card that carries the confirmed home through later steps. */
.pp-attach{position:relative;display:flex;gap:12px;align-items:center;border:1px solid var(--line);border-radius:2px;padding:10px;margin:0 0 16px;background:var(--paper)}
.pp-clip{position:absolute;top:-9px;right:12px;font-size:15px;color:#b4b4b4;line-height:1}
.pp-attach-thumb{flex:0 0 86px;height:58px;border-radius:2px;overflow:hidden;background:#e9ebe9;display:grid;place-items:center}
.pp-attach-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.pp-attach-none{font-size:9.5px;text-align:center;color:var(--gray);padding:0 4px;line-height:1.25}
.pp-attach-copy{min-width:0;font-size:12px}
/* The markup is <b> and <span>, not <strong>. A rule written against
   .pp-attach-copy strong matches nothing and the address runs straight into
   the confirmation line as "...NY 11757Confirmed by address". */
.pp-attach-copy b{display:block;font-weight:900;font-size:12.5px;line-height:1.3}
.pp-attach-copy span{display:block;color:var(--gray);font-size:11px;margin-top:2px;line-height:1.3}

/* THE FORM OWNS THE BOTTOM OF THE SCREEN (GhlForm rule 4). GhlForm sets
   data-gg-form-visible on <html> while a form is on screen; each page stands
   its own fixed furniture down off that attribute. Measured on a 390x844
   viewport: the RootLogic FAB (#effvit-cl-widget, z-index 999990, 64x64) sat
   over the bottom 70px of the form iframe, the band the Submit button sits in.
   Same line as hardie-estimate.css and james-hardie.css. */
html[data-gg-form-visible="1"] #effvit-cl-widget{display:none!important}

@media(max-width:960px){
  .pp-grid{grid-template-columns:1fr;padding-top:26px}
  .pp-bar{grid-template-columns:1fr;gap:10px}
  .pp-noob{justify-self:start}
  .pp-rail{width:100%}
  .pp-anchor{max-width:none}
}
@media(max-width:620px){
  .pp-nav{grid-template-columns:1fr;justify-items:center;gap:10px;padding:12px 16px}
  .pp-nav-side{display:none}
  .pp-nav-brand img{height:44px}
  .pp-foot{grid-template-columns:1fr;justify-items:center;gap:10px;text-align:center}
  .pp-foot-count{justify-self:center}
  .pp-btnrow{gap:9px}
  .pp-subfoot{display:none}
  .pp-btnrow .pp-btn,.pp-btnrow .pp-btn-ghost{flex:1 1 auto;text-align:center}
  .pp-bar{padding:14px 16px 0}
  .pp-grid{padding:20px 16px 30px;gap:22px}
  .pp-card{padding:20px 17px 16px}
  .pp-choices,.pp-grid2{grid-template-columns:1fr}
  .pp-actions{gap:9px}
  .pp-btn,.pp-btn-ghost{flex:1 1 auto;text-align:center}
  .pp-foot{padding:0 16px 26px}
}
@media(prefers-reduced-motion:reduce){
  .pp-rail>span,.pp-dots i{transition:none}
  .pp-btn,.pp-btn-ghost,.pp-check,.pp-choice{transition:none}
}
    `}</style>
  )
}
