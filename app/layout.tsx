import type { Metadata } from 'next';
import { connection } from 'next/server';

export const metadata: Metadata = {
  title: "A Sussy Baka's Guide to Yale",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Every page is made per request: proxy.ts gives each one its own CSP nonce.
  await connection();
  return (
    <html lang="en">
      <head>
        <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/comic-mono@0.0.1/index.css" />
      </head>
      <body>{children}</body>
    </html>
  );
}
