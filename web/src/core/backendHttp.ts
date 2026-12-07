import type { AdminAccount, Activity, ArtistCard, Backend, FingerprintDetails, Signature, PersonInput, PluginKey, Profile, StoredFingerprint, User, WorkDetail, WorkSummary } from './api.ts';

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, {
    method, credentials: 'same-origin',
    headers: method === 'GET' ? {} : { 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data as { error?: string }).error ?? 'Something went wrong. Try again.');
  return data as T;
}

/** Talks to server/app.ts. The session lives in an HttpOnly cookie, so no token is held in the page. */
export const httpBackend: Backend = {
  mode: 'server',
  me: () => call<User>('GET', '/me').catch(() => null),
  register: (input) => call<User>('POST', '/register', input),
  login: (email, password) => call<User>('POST', '/login', { email, password }),
  logout: () => call<void>('POST', '/logout'),
  saveProfile: (profile: Profile) => call<User>('PUT', '/profile', profile),
  works: () => call<WorkSummary[]>('GET', '/works'),
  activity: () => call<Activity[]>('GET', '/activity'),
  createWork: (input) => call<WorkDetail>('POST', '/works', input),
  updateWork: (id, input) => call<WorkDetail>('PUT', `/works/${id}`, input),
  work: (id) => call<WorkDetail>('GET', `/works/${id}`),
  setOwner: (id, artistId) => call<WorkDetail>('POST', `/works/${id}/owner`, { artistId }),
  deleteWork: (id, confirmTitle) => call<void>('DELETE', `/works/${id}`, { confirmTitle }),
  exportMyData: () => call<unknown>('GET', '/me/export'),
  deleteAccount: (password) => call<void>('DELETE', '/me', { password }),
  savePeople: (id, people: PersonInput[], fromSuggestion) => call<WorkDetail>('PUT', `/works/${id}/people`, fromSuggestion ? { people, fromSuggestion } : { people }),
  suggestSplit: (id, request) => call('POST', `/works/${id}/suggestion`, request),
  saveLinks: (links) => call<User>('PUT', '/profile/links', { links }),
  adminVerifyLink: (artistId, platform, verified) => call<AdminAccount>('PUT', `/admin/accounts/${encodeURIComponent(artistId)}/links/${platform}`, { verified }),
  adminSaveStanding: (artistId, standing) => call<AdminAccount>('PUT', `/admin/accounts/${encodeURIComponent(artistId)}/standing`, { standing }),
  adminFetchYouTube: (artistId) => call<AdminAccount>('POST', `/admin/accounts/${encodeURIComponent(artistId)}/youtube`),
  confirmParts: (id) => call<WorkDetail>('POST', `/works/${id}/parts/confirm`),
  claimDid: (id, claim) => call<WorkDetail>('POST', `/works/${id}/did`, claim),
  confirmDid: (id, claimId) => call<WorkDetail>('POST', `/works/${id}/did/${claimId}/confirm`),
  withdrawDid: (id, claimId) => call<WorkDetail>('POST', `/works/${id}/did/${claimId}/withdraw`),
  proposeProducers: (id, shares) => call<WorkDetail>('POST', `/works/${id}/producers`, { shares }),
  agreeProducers: (id, proposalId) => call<WorkDetail>('POST', `/works/${id}/producers/agree`, { id: proposalId }),
  send: (id) => call<WorkDetail>('POST', `/works/${id}/send`),
  decide: (id, decision) => call<WorkDetail>('POST', `/works/${id}/decision`, { decision }),
  postMessage: (id, body) => call<WorkDetail>('POST', `/works/${id}/messages`, { body }),
  requestChange: (id, text) => call<WorkDetail>('POST', `/works/${id}/requests`, { text }),
  markRequestHandled: (id) => call<WorkDetail>('POST', `/works/${id}/requests/handled`),
  pluginKeys: () => call<PluginKey[]>('GET', '/keys'),
  createPluginKey: (name) => call<{ key: string; keys: PluginKey[] }>('POST', '/keys', { name }),
  revokePluginKey: (id) => call<PluginKey[]>('DELETE', `/keys/${id}`),
  fingerprints: () => call<StoredFingerprint[]>('GET', '/fingerprints'),
  fingerprintDetails: (fp) => call<FingerprintDetails>('GET', `/works/${fp.workId}/fingerprints/${fp.fpId}/details${fp.track ? `?track=${encodeURIComponent(fp.track)}` : ''}`),
  artist: (artistId) => call<ArtistCard>('GET', `/artists/${encodeURIComponent(artistId)}`),
  uploadReceipt: (receipt, options) => call('POST', '/receipts', { receipt, ...options }),
  pairCode: () => call('POST', '/pair-codes'),
  linkRequest: (userCode) => call('GET', `/link/${encodeURIComponent(userCode)}`),
  decideLink: (userCode, approve) => call('POST', approve ? '/link/approve' : '/link/deny', { userCode }),
  lookupArtist: (name, country) => call('POST', '/profile/lookup', { name, country }),
  lookupDetails: (name, country, candidateId) => call('POST', '/profile/lookup/details', { name, country, candidateId }),
  saveAutofill: (name, country, candidateId, fields) => call('POST', '/profile/autofill', { name, country, candidateId, fields }),
  adminOverview: () => call('GET', '/admin/overview'),
  signatures: () => call<Signature[]>('GET', '/signatures'),
  fingerprintData: async (fp) => {
    const r = await fetch(`/api/works/${fp.workId}/fingerprints/${fp.fpId}`, { credentials: 'same-origin' });
    if (!r.ok) throw new Error('Could not load that fingerprint');
    return r.arrayBuffer();
  },
};

/** True when this page is being served by the Split Tracker server. */
export async function serverAvailable(): Promise<boolean> {
  try {
    const r = await fetch('/api/health', { credentials: 'same-origin' });
    return r.ok && ((await r.json()) as { ok?: boolean }).ok === true;
  } catch { return false; }
}
