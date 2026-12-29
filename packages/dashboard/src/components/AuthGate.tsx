import { type FormEvent, useState } from 'react';
import { ApiError, setupAccount, signIn } from '../api.ts';

export interface AuthGateProps {
  readonly hosted?: boolean;
  readonly unavailable?: boolean;
  readonly setupRequired: boolean;
  readonly onAuthenticated: () => void;
  readonly onRetry?: () => void;
}

export function AuthGate({
  hosted = false,
  unavailable = false,
  setupRequired,
  onAuthenticated,
  onRetry,
}: AuthGateProps) {
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (unavailable) {
    return (
      <div className="auth-page">
        <div className="auth-panel">
          <div className="brand" style={{ padding: 0 }}>
            <span className="brand-mark" aria-hidden="true">
              <span className="brand-dot lit" />
              <span className="brand-dot" />
              <span className="brand-dot" />
              <span className="brand-dot lit" />
            </span>
            <span>Flightdeck</span>
          </div>

          <h1>Could not reach Flightdeck</h1>
          <p>The server did not answer. Check your connection and try again.</p>

          <div className="auth-form">
            <button
              type="button"
              className="btn btn-primary"
              style={{ width: '100%' }}
              onClick={() => {
                onRetry?.();
              }}
            >
              Try again
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (hosted) {
    return (
      <div className="auth-page">
        <div className="auth-panel">
          <div className="brand" style={{ padding: 0 }}>
            <span className="brand-mark" aria-hidden="true">
              <span className="brand-dot lit" />
              <span className="brand-dot" />
              <span className="brand-dot" />
              <span className="brand-dot lit" />
            </span>
            <span>Flightdeck</span>
          </div>

          <h1>Sign in to Flightdeck</h1>
          <p>Sign in with your account to control your wall and settings.</p>

          <div className="auth-form">
            <button
              type="button"
              className="btn btn-primary"
              style={{ width: '100%' }}
              onClick={() => {
                window.location.assign('/auth/sign-in');
              }}
            >
              Sign in
            </button>
          </div>
        </div>
      </div>
    );
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (setupRequired) {
      if (code.trim().length === 0) {
        setError('Enter the one-time setup code printed in the Flightdeck terminal.');
        return;
      }
      if (password.length < 10) {
        setError('Use a password with at least 10 characters.');
        return;
      }
      if (password !== confirm) {
        setError('The two passwords do not match.');
        return;
      }
    } else if (password.length === 0) {
      setError('Enter your password.');
      return;
    }

    setBusy(true);
    try {
      if (setupRequired) {
        await setupAccount(code.trim(), password);
      } else {
        await signIn(password);
      }
      onAuthenticated();
    } catch (cause) {
      if (cause instanceof ApiError) {
        setError(cause.message);
      } else {
        setError('Could not reach Flightdeck.');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-panel">
        <div className="brand" style={{ padding: 0 }}>
          <span className="brand-mark" aria-hidden="true">
            <span className="brand-dot lit" />
            <span className="brand-dot" />
            <span className="brand-dot" />
            <span className="brand-dot lit" />
          </span>
          <span>Flightdeck</span>
        </div>

        <h1>{setupRequired ? 'Set up Flightdeck' : 'Sign in to Flightdeck'}</h1>
        <p>
          {setupRequired
            ? 'Enter the one-time setup code from your terminal and choose a password.'
            : 'Enter your password to control your wall and settings.'}
        </p>

        <form className="auth-form" onSubmit={(event) => void submit(event)}>
          {setupRequired && (
            <label className="field">
              <span className="field-label">Setup code</span>
              <input
                className="input mono"
                type="text"
                autoComplete="one-time-code"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                placeholder="XXXX-XXXX"
                autoFocus
              />
            </label>
          )}

          <label className="field">
            <span className="field-label">{setupRequired ? 'New password' : 'Password'}</span>
            <input
              className="input"
              type="password"
              autoComplete={setupRequired ? 'new-password' : 'current-password'}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={setupRequired ? 'At least 10 characters' : 'Your password'}
              autoFocus={!setupRequired}
            />
          </label>

          {setupRequired && (
            <label className="field">
              <span className="field-label">Confirm password</span>
              <input
                className="input"
                type="password"
                autoComplete="new-password"
                value={confirm}
                onChange={(event) => setConfirm(event.target.value)}
                placeholder="Type it again"
              />
            </label>
          )}

          {error && (
            <div className="alert-banner error" role="alert" style={{ marginBottom: 0 }}>
              <span>{error}</span>
            </div>
          )}

          <button type="submit" className="btn btn-primary" disabled={busy} style={{ width: '100%' }}>
            {busy ? 'Please wait...' : setupRequired ? 'Finish setup' : 'Sign in'}
          </button>
        </form>
      </div>
    </div>
  );
}
