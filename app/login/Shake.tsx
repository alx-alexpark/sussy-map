'use client';
// A failed sign-in (?e=...) gets no words, just a shake of the link.
import { useEffect } from 'react';

export default function Shake() {
  useEffect(() => {
    if (!new URLSearchParams(location.search).has('e')) return;
    document.querySelector('.signin')?.classList.add('nope');
    history.replaceState(null, '', '/login');
  }, []);
  return null;
}
