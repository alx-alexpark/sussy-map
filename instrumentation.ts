// Next runs this once when the server starts. The work is in lib/startup.ts,
// which only the Node.js runtime loads.
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') await import('./lib/startup');
}
