const f = document.getElementById('f');
const err = document.getElementById('err');
fetch('/api/public/brand').then((r) => r.json()).then((b) => { document.title = `Sign in · ${b.name}`; document.getElementById('logo').alt = b.name; }).catch(() => {});
f.addEventListener('submit', async (e) => {
  e.preventDefault();
  err.textContent = '';
  const res = await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: document.getElementById('email').value, password: document.getElementById('password').value }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { err.textContent = data.error || 'Sign-in failed'; return; }
  const next = new URLSearchParams(location.search).get('next');
  location.href = next && next.startsWith('/') && !next.startsWith('//') ? next : '/';
});
