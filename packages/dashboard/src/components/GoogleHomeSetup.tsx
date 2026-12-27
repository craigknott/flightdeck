import { type FormEvent, useState } from 'react';
import { ApiError, createToken } from '../api.ts';

const hook = 'presence/update-household';
const authSecret = 'flightdeck_presence_authorization';
const hostnamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function homeAssistantPackage(endpoint: string): string {
  return `input_text:
  flightdeck_occupancy:
    name: Flightdeck Occupancy State

template:
  - switch:
      - name: Flightdeck Occupied
        unique_id: flightdeck_occupied
        state: "{{ is_state('input_text.flightdeck_occupancy', 'home') }}"
        turn_on:
          action: input_text.set_value
          target:
            entity_id: input_text.flightdeck_occupancy
          data:
            value: home
        turn_off:
          action: input_text.set_value
          target:
            entity_id: input_text.flightdeck_occupancy
          data:
            value: away

rest_command:
  flightdeck_household:
    url: ${JSON.stringify(endpoint)}
    method: POST
    headers:
      authorization: !secret ${authSecret}
    content_type: application/json
    payload: >-
      {"state": "{{ occupancy }}"}

automation:
  - id: flightdeck_household_occupancy
    alias: Send household occupancy to Flightdeck
    mode: queued
    triggers:
      - trigger: state
        entity_id: input_text.flightdeck_occupancy
        to: [home, away]
      - trigger: homeassistant
        event: start
      - trigger: time_pattern
        minutes: "/5"
    conditions:
      - condition: template
        value_template: "{{ states('input_text.flightdeck_occupancy') in ['home', 'away'] }}"
    actions:
      - action: rest_command.flightdeck_household
        data:
          occupancy: "{{ states('input_text.flightdeck_occupancy') }}"`;
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === 'localhost.' ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname) ||
    hostname === '[::1]'
  );
}

function dashboardUrl(address: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  const hostname = url.hostname.replace(/\.$/, '');
  const validHostname =
    hostname.startsWith('[') || (hostname.length <= 253 && hostnamePattern.test(hostname));
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !validHostname ||
    url.port === '0' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    return undefined;
  }
  return url;
}

function CodeToCopy({ label, value }: { readonly label: string; readonly value: string }) {
  const [feedback, setFeedback] = useState('');

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback('Copied.');
    } catch {
      setFeedback('Select and copy the text below.');
    }
  };

  return (
    <div className="action-row">
      <div className="row-head">
        <strong>{label}</strong>
        <button type="button" className="btn btn-sm" onClick={() => void copy()}>
          Copy {label}
        </button>
      </div>
      {feedback && <p role="status">{feedback}</p>}
      <pre className="code-block" aria-label={label}>
        {value}
      </pre>
    </div>
  );
}

export function GoogleHomeSetup({
  ready,
  onError,
}: {
  readonly ready: boolean;
  readonly onError: (message: string, status?: number) => void;
}) {
  const [address, setAddress] = useState(() =>
    isLoopback(window.location.hostname) ? '' : window.location.origin,
  );
  const [busy, setBusy] = useState(false);
  const [bridgeSecret, setBridgeSecret] = useState<string | null>(null);
  const url = dashboardUrl(address);

  const prepare = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || bridgeSecret !== null) return;
    if (!url) {
      onError('Use a Flightdeck dashboard address with only the scheme, host and optional port.');
      return;
    }
    setBusy(true);
    try {
      const { secret } = await createToken({
        name: 'Google Home household occupancy',
        scope: `hook:${hook}`,
        input: {},
        inUrl: false,
        expires: null,
      });
      setBridgeSecret(secret);
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not create the Google Home setup token.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="pane">
      <summary>Google Home setup</summary>
      <p className="field-desc">
        Use Home Assistant linked to Google Home to report when the first person arrives or the last person
        leaves.
      </p>
      {!ready ? (
        <p className="field-desc">Enable Presence and Track household occupancy, then save.</p>
      ) : (
        <form className="action-row" onSubmit={(event) => void prepare(event)}>
          <label className="field">
            <span className="field-label">Flightdeck address reachable by Home Assistant</span>
            <input
              className="input"
              type="url"
              required
              placeholder="http://192.168.1.50:8771"
              disabled={busy}
              value={address}
              onChange={(event) => setAddress(event.target.value)}
            />
          </label>
          {url && isLoopback(url.hostname) ? (
            <p className="field-desc">
              Use this address only if Home Assistant shares Flightdeck’s network host.
            </p>
          ) : url && url.hostname !== window.location.hostname ? (
            <p className="field-desc">
              If Flightdeck rejects this hostname, add it with <code>--allow-host</code> or use Flightdeck’s
              LAN address.
            </p>
          ) : null}
          {bridgeSecret === null && (
            <div>
              <button type="submit" className="btn btn-sm btn-primary" disabled={busy}>
                {busy ? 'Generating…' : 'Generate Google Home setup'}
              </button>
            </div>
          )}
        </form>
      )}
      {ready && bridgeSecret !== null && (
        <>
          <ol className="field-desc">
            <li>
              Save the package as <code>packages/flightdeck_presence.yaml</code> in Home Assistant. If
              packages are new to your setup, add <code>packages: !include_dir_named packages</code> under{' '}
              <code>homeassistant:</code> in <code>configuration.yaml</code>.
            </li>
            <li>
              Add the secret to Home Assistant’s <code>secrets.yaml</code> and restart Home Assistant. Copy it
              before leaving this page. You can revoke the token under Settings → Tokens.
            </li>
            <li>
              Expose <strong>Flightdeck Occupied</strong> to Google Home. For manual integrations with
              selective exposure, enable <code>switch.flightdeck_occupied</code> in <code>entity_config</code>
              . If it does not appear, ask Google to sync your devices. Turn the switch on when someone comes
              home and off when everyone is away.
            </li>
            <li>
              Test the switch in Google Home and check <strong>Household occupied</strong> in Flightdeck’s
              Live view. Set the switch to match the current household state after testing.
            </li>
          </ol>
          {url ? (
            <CodeToCopy
              key={url.origin}
              label="Home Assistant package"
              value={homeAssistantPackage(`${url.origin}/hooks/${hook}`)}
            />
          ) : (
            <p className="field-desc">Enter a Flightdeck address to generate the package.</p>
          )}
          <CodeToCopy label="Home Assistant secret" value={`${authSecret}: "Bearer ${bridgeSecret}"`} />
        </>
      )}
    </details>
  );
}
