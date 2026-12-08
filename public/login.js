// Scripts for the pages you see before signing in. They live here, not inline,
// so the Content-Security-Policy can refuse every inline script.

// The Google relay page: pass the ID token on to /auth/google/finish.
const relay = document.getElementById('f');
if (relay) relay.submit();

// The sign-in page: no words on failure, just a shake.
const signin = document.querySelector('.signin');
if (signin && new URLSearchParams(location.search).has('e')) {
  signin.classList.add('nope');
  history.replaceState(null, '', '/login');
}
