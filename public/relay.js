// The Google relay page (app/auth/google/callback): pass the ID token on to
// /auth/google/finish. A file, not inline, so the CSP can refuse inline scripts.
const relay = document.getElementById('f');
if (relay) relay.submit();
