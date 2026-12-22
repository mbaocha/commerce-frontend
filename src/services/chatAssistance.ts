// ADR-011 assistance enablement. Core reads the same two lists with the same
// grammar; neither service alone can turn a tenant on.
export type AssistanceState = 'on' | 'drain' | 'off';

function tenants(raw = '') {
  return new Set((raw ? raw.split(',') : []).map((part) => {
    const value = Number(part);
    if (!/^[1-9]\d{0,15}$/.test(part) || !Number.isSafeInteger(value)) {
      throw new Error('Invalid tenant list');
    }
    return value;
  }));
}

// A malformed value in either list disables every tenant.
function lists() {
  try {
    return {
      on: tenants(process.env.DIALOGCART_ASSISTANCE_TENANTS),
      drain: tenants(process.env.DIALOGCART_ASSISTANCE_DRAIN_TENANTS),
    };
  } catch {
    return null;
  }
}

export function assistanceState(organization: number): AssistanceState {
  const listed = lists();
  if (listed?.drain.has(organization)) {
    return 'drain';
  }
  return listed?.on.has(organization) ? 'on' : 'off';
}

// The local-development ordinary (no assistance) sender of a tenant in neither list.
export function localSender(organization: number) {
  return !!lists() && assistanceState(organization) === 'off'
    && process.env.DIALOGCART_LOCAL_DEVELOPMENT === '1' && process.env.NODE_ENV !== 'production'
    && process.env.DIALOGCART_LOCAL_CHAT_ORG === String(organization);
}
