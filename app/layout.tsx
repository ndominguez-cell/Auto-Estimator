import { BRAND } from '@/lib/branding';
import type { Metadata } from 'next';
import localFont from 'next/font/local';
import './globals.css';

// Vendored Latin woff2 files (see app/fonts/OFL.txt). next/font/google downloads
// CSS at build time, and Google sometimes returns extensionless /l/font?kit=
// URLs. Next 16.4.2's webpack loader then crashes on a null extension match
// (`Cannot read properties of null (reading '1')`). Local files skip that fetch.
const plexSans = localFont({
  src: [
    { path: './fonts/ibm-plex-sans-latin-300.woff2', weight: '300', style: 'normal' },
    { path: './fonts/ibm-plex-sans-latin-400.woff2', weight: '400', style: 'normal' },
    { path: './fonts/ibm-plex-sans-latin-500.woff2', weight: '500', style: 'normal' },
    { path: './fonts/ibm-plex-sans-latin-600.woff2', weight: '600', style: 'normal' },
  ],
  variable: '--font-sans',
  display: 'swap',
});

const plexMono = localFont({
  src: [
    { path: './fonts/ibm-plex-mono-latin-400.woff2', weight: '400', style: 'normal' },
    { path: './fonts/ibm-plex-mono-latin-500.woff2', weight: '500', style: 'normal' },
    { path: './fonts/ibm-plex-mono-latin-600.woff2', weight: '600', style: 'normal' },
  ],
  variable: '--font-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: `${BRAND.companyName} · Bid Platform`,
  description: `Bid tracking, estimating, and proposal workflow for ${BRAND.companyName}.`,
};

// Inline script preloads the saved theme before paint to prevent flash.
const themePreload = `
try {
  const t = localStorage.getItem('ae-theme');
  if (t === 'dark') document.documentElement.dataset.theme = 'dark';
} catch (e) {}
`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${plexSans.variable} ${plexMono.variable}`}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themePreload }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
