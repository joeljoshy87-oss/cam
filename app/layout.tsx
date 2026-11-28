import type { Metadata } from 'next';
import { Plus_Jakarta_Sans, JetBrains_Mono } from 'next/font/google';
import './globals.css';

const plusJakarta = Plus_Jakarta_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-jakarta',
  display: 'swap',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-jetbrains',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'DualLink Studio — Dual-Camera Multichannel RTMP & Termux Relay',
  description:
    'Stream your phone camera and USB webcam simultaneously on separate ultra-low-latency H.264 channels with dual RTMP output and direct Termux share links.',
  openGraph: {
    title: 'DualLink Studio — Dual-Camera Multichannel RTMP & Termux Relay',
    description:
      'Stream your phone camera and USB webcam simultaneously on separate ultra-low-latency H.264 channels with dual RTMP output and direct Termux share links.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'DualLink Studio — Dual-Camera Multichannel RTMP & Termux Relay',
    description:
      'Stream your phone camera and USB webcam simultaneously on separate ultra-low-latency H.264 channels with dual RTMP output and direct Termux share links.',
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="en"
      className={`${plusJakarta.variable} ${jetbrainsMono.variable} dark`}
    >
      <body
        suppressHydrationWarning
        className="min-h-screen bg-[#090c10] text-slate-100 font-sans selection:bg-amber-500/30 selection:text-amber-100"
      >
        {children}
      </body>
    </html>
  );
}
