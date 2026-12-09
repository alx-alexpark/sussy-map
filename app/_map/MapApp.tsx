'use client';
// Starts the map (app/_map/map.js) once the page is on screen. Leaflet needs
// `window`, so it's loaded here, in the browser, never on the server.
import { useEffect } from 'react';

export type Me = { email: string; role: string; admin: boolean; editor: boolean; anonymous: boolean };

export default function MapApp({ me }: { me: Me }) {
  useEffect(() => {
    let stop: (() => void) | undefined, cancelled = false;
    Promise.all([import('leaflet'), import('./map.js')]).then(([L, { start }]) => {
      if (!cancelled) stop = start(L.default ?? L, me);
    });
    return () => { cancelled = true; stop?.(); };
  }, [me]);
  return null;
}
