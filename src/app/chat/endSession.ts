// ADR-012 6E §1: the server ends the caller's own provider session and says whether it is confirmed.
// The session is the one the bearer token names; nothing in the body chooses it.
export async function endSession(jwt: string | null) {
  if (!jwt) {
    return false;
  }
  try {
    const response = await fetch('/api/chat', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${jwt}` }, body: JSON.stringify({ action: 'sign-out' }) });
    return response.ok && (await response.json() as { confirmed?: unknown }).confirmed === true;
  } catch {
    return false;
  }
}
