import type { Metadata } from 'next'
import { Inter, Instrument_Serif } from 'next/font/google'
import './globals.css'
import ToastProvider from '@/components/providers/ToastProvider'
import { AmbientBackground } from '@/components/ui/ambient-background'

// One face, loaded once, at the root. A font imported inside a single screen
// is why that screen reads as designed and the rest does not.
// `-apple-system` leads the stack (see --font-sans in globals.css); Inter is
// the fallback that carries non-Apple platforms, so it is exposed as a
// variable rather than applied as a class.
const inter = Inter({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-inter',
  display: 'swap',
})

// Page titles in the signed-in app (Ledger skin). Used only by `h1` there.
const serif = Instrument_Serif({
  subsets: ['latin'],
  weight: '400',
  variable: '--font-serif',
  display: 'swap',
})

// Search Console / Bing Webmaster ownership tokens. Set in Vercel; absent locally.
const GOOGLE_VERIFICATION = process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION
const BING_VERIFICATION = process.env.NEXT_PUBLIC_BING_SITE_VERIFICATION

// No `alternates.canonical` here on purpose: children inherit root metadata,
// so a root canonical of '/' would point every page at the homepage. Each
// public page sets its own.
export const metadata: Metadata = {
  metadataBase: new URL('https://kyriq.com'),
  title: {
    default: 'Kyriq | Check Reconciliation for QuickBooks Online',
    template: '%s | Kyriq',
  },
  description: 'Check reconciliation software for QuickBooks Online. Upload a bank statement, match every check, approve exact matches in bulk and clear them in QBO.',
  applicationName: 'Kyriq',
  // app/apple-icon.png is the PNG iOS needs; an SVG apple-touch-icon is ignored.
  icons: {
    icon: '/brand/kyriq-app-icon.svg',
  },
  verification: {
    ...(GOOGLE_VERIFICATION ? { google: GOOGLE_VERIFICATION } : {}),
    other: {
      // ChatGPT business profile claim (requested 12/2026). Public by design.
      'business-profile-verification': 'H0Kv7eOAhJeK8Jn8z5I2oWy5BTLldOAscDM5XGwWM-o',
      ...(BING_VERIFICATION ? { 'msvalidate.01': BING_VERIFICATION } : {}),
    },
  },
  openGraph: {
    title: 'Kyriq | Check Reconciliation for QuickBooks Online',
    description: 'Reconcile checks with confidence while your team stays in control of every approval.',
    // A purpose-built 1200x630 JPEG, NOT one of the 4K landing PNGs.
    // Social scrapers fetch this URL directly and never go through Next's image
    // optimiser, so whatever is named here is downloaded at full size. The 4K
    // source is 5.79MB, over X's 5MB cap and far past the few hundred KB
    // WhatsApp will wait for — the preview silently does not render. This is
    // 86KB. Now a real extension screenshot: chrome-extension/store-assets/shots/build.py writes it.
    images: [{ url: '/landing/og-card-1200x630.jpg', width: 1200, height: 630 }],
    type: 'website',
    siteName: 'Kyriq',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Kyriq | Check Reconciliation for QuickBooks Online',
    description: 'Reconcile checks with confidence while your team stays in control of every approval.',
    images: ['/landing/og-card-1200x630.jpg'],
  },
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en" className={`${inter.variable} ${serif.variable}`}>
      <body>
        {/* Glass needs something behind it to refract. Mounted once, here. */}
        <AmbientBackground />
        <ToastProvider />
        {children}
      </body>
    </html>
  )
}
