import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api, { tokenStore } from '../api/client';
import { ROUTES } from '../config/site';

/**
 * Cross-Origin Audited Impersonation Redemption Page (P0-DEF-022 / F-01 / F-22).
 * Reads single-use 60s code from URL fragment (#code=...), clears URL immediately,
 * exchanges via POST /v1/auth/impersonation/redeem, and stores canonical RS256 token on this origin.
 */
export default function ImpersonateRedeem({ onLogin }) {
  const navigate = useNavigate();
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    const hash = window.location.hash || '';
    const params = new URLSearchParams(hash.replace(/^#/, ''));
    const code = params.get('code');

    // Immediately scrub fragment from browser history
    window.history.replaceState(null, '', '/auth/impersonate');

    if (!code) {
      setError('Missing or expired impersonation code.');
      return;
    }

    (async () => {
      try {
        const { data } = await api.post('/auth/impersonation/redeem', { code });
        if (!active) return;
        tokenStore.set(data.token, null);
        localStorage.setItem('user', JSON.stringify(data.user));
        localStorage.setItem('onboardingComplete', '1');
        if (onLogin) onLogin(data.user);
        navigate(ROUTES.app, { replace: true });
      } catch (err) {
        if (!active) return;
        setError(err?.response?.data?.error || 'Impersonation code expired or invalid.');
      }
    })();

    return () => {
      active = false;
    };
  }, [navigate, onLogin]);

  return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      <div style={{ maxWidth: 420, textAlign: 'center' }}>
        <h2>{error ? 'Impersonation Failed' : 'Starting Audited Support Session...'}</h2>
        <p style={{ opacity: 0.75, marginTop: 8 }}>
          {error || 'Exchanging one-time operator code for a scoped 15-minute Markova RS256 session.'}
        </p>
      </div>
    </div>
  );
}
