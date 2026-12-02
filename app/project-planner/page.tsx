import type { Metadata } from 'next'
import ProjectPlannerClient from '@/components/pages/ProjectPlannerClient'

// Hidden homeowner project planner. Unlinked by design: it is in no nav, no
// footer, no sitemap, and nothing on either domain links to it.
//
// NOT SECURE, and nobody should describe it as such. Anyone who knows the URL
// can open it — there is no login and no token. "Unlinked" only means
// undiscoverable by browsing, which is a different property from protected.
//
// Two independent noindex layers, deliberately redundant:
//   1. app/robots.ts disallows the whole more. subdomain (`disallow: '/'`).
//   2. the page-level robots directive below.
// Layer 1 is host-wide and could be relaxed by someone adding a crawlable
// route later; layer 2 travels with this page. Neither is load-bearing alone.
//
// Google Maps Platform usage on this page bills Efferent Media's EFFVIT
// Billing account via the dedicated `goodguys-planner-test` project. That is a
// TEMPORARY testing arrangement — production ownership and billing have to be
// moved to the client before this is treated as a permanent page.
export const metadata: Metadata = {
  title: 'Plan Your Roofing or Siding Project | Good Guys Contracting',
  description:
    'Confirm your Long Island home, tell us what the project involves, and request an in-person inspection and written estimate from Good Guys Contracting.',
  robots: 'noindex, nofollow',
}

export default function Page() {
  return <ProjectPlannerClient />
}
