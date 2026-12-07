import type { Agreement, DidItem, DidSize, DidState, ProducerShare } from './work.ts';
import type { Decision, Person, WorkStatus } from './splits.ts';
import type { PartChoice, WritingCredit } from './contribution.ts';
import type { Band, LinkPlatform, ProfileLinks, Standing } from './standing.ts';
import type { FromSuggestion, SuggestOptions, Suggestion } from './suggest.ts';
import type { AutofillEntry, DetailsResult, FillField, LookupResult } from './autofill.ts';

export interface Profile {
  artistName: string;
  legalName: string;
  role: string;
  pro: string;
  ipi: string;
  publisher: string;
  publisherIpi: string;
  isni: string;
  phone: string;
}
export interface User extends Profile {
  id: number; email: string;
  /** True for an administrator: the Admin screen is shown. */
  isAdmin?: boolean;
  /** Public code others use to add this person to a split sheet. */
  artistId: string;
  /** Their music profiles, each unverified until an administrator has checked it is theirs. */
  links: ProfileLinks;
  /** Their own audience figures, entered by an administrator; null until there are any. Nobody else on a song sees them. */
  standing: Standing | null;
  /** What "Fill in my details" saved from public sources, with when and where from. */
  autofill?: AutofillEntry[];
}
/** What someone's Artist ID reveals: enough to put them on a split sheet. */
export interface ArtistCard { artistId: string; artistName: string; legalName: string; role: string; pro: string; ipi: string; publisher: string; publisherIpi: string; email: string }

export interface WorkSummary {
  id: string;
  title: string;
  /** Album or project the song is filed under; '' means a single. */
  album: string;
  status: WorkStatus;
  /** True when you may change this song: you own it or you started it. */
  isOwner: boolean;
  /** Public code typed into the plugin, with the person's Artist ID, to connect a project to this song. */
  songCode: string;
  ownerName: string;
  ownerArtistId: string;
  /** True for every song made on the website. False only on older songs a plugin started without naming an owner. */
  ownerStated: boolean;
  /** True when you are the owner (not merely the person who started it). */
  youOwn: boolean;
  people: string[];
  yourWriterShare: number | null;
  /** People with a share who have not approved yet (only while sent). */
  awaiting: number;
  needsYou: boolean;
  updatedAt: number;
}
export interface Message { id: number; author: string; mine: boolean; body: string; time: number }
export interface WorkEvent { time: number; type: string; text: string; hash: string }
/** One DAW project feeding a song. Each collaborator's project is its own source. */
export interface SourceInfo { artistName: string; /** Set when this project's record came from an offline receipt file: who uploaded it. `artistName` is then who the receipt says made it. */ receiptUploadedBy?: string; isOwner: boolean; syncedAt: number; logIntact: boolean; logEntries: number; tracks: number; takes: number; bounces: number }

export interface WorkDetail extends WorkSummary {
  isrc: string;
  iswc: string;
  /** Goes up on every change to the split sheet. */
  splitVersion: number;
  sources: SourceInfo[];
  rows: Person[];
  yourDecision: Decision | null;
  /** The latest change request that whoever manages the song has not yet marked as handled. */
  openRequest: { artistName: string; text: string; time: number } | null;
  messages: Message[];
  events: WorkEvent[];
  /** False if the stored history no longer matches its own hash chain. */
  chainIntact: boolean;
  /** Null until the plugin has synced this song. */
  evidence: Evidence | null;
  /** "What each person did": every claim, counted (someone else confirmed it) or waiting. */
  did: DidState[];
  /** The producers' latest proposal for sharing the producer portion, or null. */
  producerAgreement: Agreement | null;
  /** The names in the producer portion now, which an agreement must name. */
  producerPool: string[];
  /** The signed-in person's name as it counts on this song (their row, or their account name if they manage it without a row); '' when neither. */
  youAre: string;
}
export interface Activity { work: string; time: number; text: string }

/**
 * How much a signal was heard in a bounce, as the plugin measured it (windows of about 50 ms whose RMS level
 * is at least -60 dBFS count as heard). Every field is absent on evidence stored before this existed, and
 * null when the plugin did not measure it (an older plugin).
 */
export interface HeardStem {
  /** Total time the track was above the gate, in seconds. 0: in the project but not heard in that bounce. */
  audibleSeconds?: number | null;
  /** Average (energy-mean RMS) level while it was heard, dBFS. null if it never was. */
  levelDb?: number | null;
  /** Highest sample of the bounce, dBFS. null if the track was silent. */
  peakDb?: number | null;
  /** audibleSeconds as a share of the bounce's length, 0 to 1. */
  coverage?: number | null;
  /** This stem's share of the energy of all stems in that bounce, 0 to 1. */
  energyShare?: number | null;
  /** The stem's raw energy: the sum, over the windows it was heard in, of mean square × seconds. The same unit as the mix's `energy`. 0 when it was not heard. */
  energy?: number | null;
}
/** The same measurement for the full mix the plugin on the master received. */
export interface HeardMix { audibleSeconds: number; levelDb: number | null; peakDb: number | null; energy: number }

/** What the plugin recorded for a song, as last uploaded. */
export interface Evidence {
  syncedAt: number;
  /** False if the plugin's log no longer matches its own hash chain. */
  logIntact: boolean;
  logEntries: number;
  chainHead: string;
  splitsLocked: boolean;
  sessionSeconds: number;
  recordSeconds: number;
  /** `source` says whose project each item came from, when several projects feed the song. */
  tracks: { trackName: string; person: string; signalSeconds: number; recordSeconds: number; takes: number; source?: string }[];
  takes: { track: string; person: string; num: number; time: number; durationSecs: number; songPos: number; source?: string }[];
  bounces: { num: number; time: number; durationSecs: number; fpId: string; fileSha: string; fileName?: string; source?: string;
    /** Absent on older evidence; null when the plugin did not measure the mix. */
    mix?: HeardMix | null;
    /** `fpId` is '' for a track that was not heard: it has a measurement but no fingerprint. */
    stems: ({ trackName: string; person: string; fpId: string } & HeardStem)[] }[];
  playSeconds?: number;
  /** Computers that have opened the project, as the plugin lists them. */
  computers?: { name: string; os: string; firstSeen: number; lastSeen: number; opens: number }[];
  project: { fileName: string; sha: string; daw: string; time: number } | null;
  /** Every project-file signature in the plugin's log, oldest first. */
  projects: { fileName: string; daw: string; sha: string; time: number }[];
}
/** The file the plugin saves when it cannot reach the website: what a sync would have sent, plus the fingerprints. */
export interface ReceiptFile {
  format: 'split-tracker-receipt';
  version: 1;
  madeAt: number;
  /** The linked account, if the plugin knew one; otherwise ''. Stated by the plugin, not checked. */
  madeBy: string;
  computer: string;
  /** SHA-256 of `payload`, so a damaged or edited file is noticed. */
  payloadSha256: string;
  /** The sync payload as JSON text. */
  payload: string;
  /** Fingerprint id -> the fingerprint file in base64. Codes worked out from the audio, never audio. */
  fingerprints: Record<string, string>;
}
/** 'new' follows the Song code inside the receipt; 'add' puts a receipt that has none on the song `workId`, which you must manage. */
export interface ReceiptOptions { mode: 'new' | 'add'; workId?: string }
export interface ReceiptResult { workId: string; title: string; created: boolean; logIntact: boolean; fingerprints: number; fingerprintsMissing: number }
/** An account as the administrator sees it, with its profile links, audience figures and the internal measure worked out from them. */
export interface AdminAccount {
  email: string; artistId: string; artistName: string; legalName: string; role: string; joined: number; songs: number; isAdmin: boolean;
  links: ProfileLinks; standing: Standing | null;
  /** Internal. Never shown to artists: the measure (0 to 100, or null when not measured), its band, and how it was reached, in lines whose first is that label. */
  internal: { label: string; measure: number | null; band: Band | null; lines: string[] };
}
/**
 * What a manager asks a suggestion with. Options left out take their defaults. `parts` (who wrote each
 * part, and its side) and `credits` (writing that left no track) are remembered on the song when given;
 * when both are left out, the ones remembered last are used.
 */
export interface SuggestionRequest { options?: Partial<SuggestOptions>; parts?: PartChoice[]; credits?: WritingCredit[] }
/** The administrator's overview of the whole site. */
export interface AdminOverview {
  totals: { accounts: number; songs: number; signed: number; waiting: number; newAccountsThisWeek: number; songsChangedToday: number };
  accounts: AdminAccount[];
  /** True when the server has a YouTube API key, so figures can be fetched from YouTube. */
  youtubeFetch: boolean;
  songs: { title: string; album: string; status: WorkStatus; owner: string; songCode: string; people: number; projects: number; updated: number }[];
}
export interface PluginKey { id: number; name: string; key: string; createdAt: number; lastUsedAt: number | null }
export interface StoredFingerprint { workId: string; fpId: string; title: string; kind: 'Master' | 'Stem'; name: string; /** Track name for a stem, '' for the master. */ track: string; bounce: number; seconds: number }
export interface LogLine { time: number; type: string; text: string }
/** Everything known about one master or stem, with only the log lines that concern it. */
export interface FingerprintDetails {
  kind: 'Master' | 'Stem';
  title: string;
  album: string;
  fpId: string;
  seconds: number;
  bounce: { num: number; time: number; durationSecs: number; fileSha: string };
  /** For a stem: the track it came from. */
  track: { trackName: string; person: string; signalSeconds: number; recordSeconds: number; takes: number } | null;
  takes: { num: number; time: number; durationSecs: number; songPos: number; person: string }[];
  /** For a master: the stems sealed with it. */
  stems: { trackName: string; person: string }[];
  log: LogLine[];
}

/** A signature the plugin recorded: a project file as saved at some moment, or a sealed export. */
export interface Signature { workId: string; title: string; kind: 'Project file' | 'Sealed export'; label: string; sha: string; time: number; latest: boolean }

export type PersonInput = Omit<Person, 'status'>;

/** A computer waiting for its owner to approve it in the browser. */
export interface LinkRequest { userCode: string; computerName: string; expiresAt: number; status: 'pending' | 'approved' | 'denied' }

/** Everything the screens need. Implemented by the real server and by the in-page preview. */
export interface Backend {
  readonly mode: 'server' | 'preview';
  me(): Promise<User | null>;
  register(input: { email: string; password: string; artistName: string; legalName: string }): Promise<User>;
  login(email: string, password: string): Promise<User>;
  logout(): Promise<void>;
  saveProfile(profile: Profile): Promise<User>;
  works(): Promise<WorkSummary[]>;
  activity(): Promise<Activity[]>;
  /** `copyFrom` starts the new song with the split of one of your other songs, e.g. the rest of the album. */
  createWork(input: { title: string; album: string; copyFrom?: string }): Promise<WorkDetail>;
  updateWork(id: string, input: { title: string; album: string; isrc?: string; iswc?: string }): Promise<WorkDetail>;
  /** Hands the song to another account, by their Artist ID. */
  setOwner(id: string, artistId: string): Promise<WorkDetail>;
  /** Deletes a song you own that has not been signed. `confirmTitle` must be its exact title. */
  deleteWork(id: string, confirmTitle: string): Promise<void>;
  /** Everything held about you, as one object. */
  exportMyData(): Promise<unknown>;
  deleteAccount(password: string): Promise<void>;
  work(id: string): Promise<WorkDetail>;
  /** `fromSuggestion` is sent when the numbers started from a suggested split, so the history says so. */
  savePeople(id: string, people: PersonInput[], fromSuggestion?: FromSuggestion): Promise<WorkDetail>;
  /** A suggested split for a draft song you manage. The sheet is not changed; only your choices about who wrote what are remembered. */
  suggestSplit(id: string, request: SuggestionRequest): Promise<Suggestion>;
  /** Saves your music profile links. A link that changed goes back to unverified. */
  saveLinks(urls: Record<LinkPlatform, string>): Promise<User>;
  /** Administrators only: marks one profile link of an account as verified, or not. */
  adminVerifyLink(artistId: string, platform: LinkPlatform, verified: boolean): Promise<AdminAccount>;
  /** Administrators only: saves an account's audience figures. */
  adminSaveStanding(artistId: string, standing: Standing): Promise<AdminAccount>;
  /** Administrators only: fetches an account's YouTube figures with the official API. Rejects when the server has no API key. */
  adminFetchYouTube(artistId: string): Promise<AdminAccount>;
  /** Confirms the parts tagged to you in the song's final bounce. For anyone on the sheet. */
  confirmParts(id: string): Promise<WorkDetail>;
  /** "What I did": says what someone on the sheet did. Yourself, or anyone if you manage the song. It counts once someone else confirms it. */
  claimDid(id: string, claim: { who: string; item: DidItem; size: DidSize }): Promise<WorkDetail>;
  /** Confirms what someone else said they did. Not your own. */
  confirmDid(id: string, claimId: string): Promise<WorkDetail>;
  /** Takes a claim back. For whoever made it, whoever it is about, or whoever manages the song. */
  withdrawDid(id: string, claimId: string): Promise<WorkDetail>;
  /** Proposes how the producers share the producer portion. For a producer in it, or whoever manages the song. */
  proposeProducers(id: string, shares: ProducerShare[]): Promise<WorkDetail>;
  /** Agrees to the latest producers' proposal. For a producer it names. */
  agreeProducers(id: string, proposalId: string): Promise<WorkDetail>;
  send(id: string): Promise<WorkDetail>;
  decide(id: string, decision: 'approved' | 'declined'): Promise<WorkDetail>;
  postMessage(id: string, body: string): Promise<WorkDetail>;
  /** Asks whoever manages the song to change the split. For people on the song who cannot change it themselves. */
  requestChange(id: string, text: string): Promise<WorkDetail>;
  /** Marks the latest change request as dealt with. For whoever manages the song. */
  markRequestHandled(id: string): Promise<WorkDetail>;
  pluginKeys(): Promise<PluginKey[]>;
  createPluginKey(name: string): Promise<{ key: string; keys: PluginKey[] }>;
  revokePluginKey(id: number): Promise<PluginKey[]>;
  /** Fingerprints the plugin uploaded for the songs you can see. */
  fingerprints(): Promise<StoredFingerprint[]>;
  fingerprintData(fp: StoredFingerprint): Promise<ArrayBuffer>;
  fingerprintDetails(fp: Pick<StoredFingerprint, 'workId' | 'fpId' | 'track'>): Promise<FingerprintDetails>;
  /** Project-file and export signatures for the songs you can see, to cross-check a file against. */
  signatures(): Promise<Signature[]>;
  /** Adds an offline receipt file from the plugin to the song its Song code names, or to one you manage. */
  uploadReceipt(receipt: ReceiptFile, options: ReceiptOptions): Promise<ReceiptResult>;
  /** A short code to type into the plugin, which links that computer to this account. */
  pairCode(): Promise<{ code: string; expiresAt: number; minutes: number }>;
  /** A computer waiting to be linked ("Link this computer" in the plugin), by the code the plugin shows. */
  linkRequest(userCode: string): Promise<LinkRequest>;
  /** Links that computer to this account (it gets its own plugin key), or refuses it. */
  decideLink(userCode: string, approve: boolean): Promise<void>;
  /** "Fill in my details", step 1: up to three people the name may belong to, from public sources. */
  lookupArtist(name: string, country: string): Promise<LookupResult & { note: string }>;
  /** Step 2, after "This is me": every field the look-up would fill for that person, each with its source. */
  lookupDetails(name: string, country: string, candidateId: string): Promise<DetailsResult>;
  /** Step 3, "Save these details": saves the ticked fields (as they stand after any edits). */
  saveAutofill(name: string, country: string, candidateId: string, fields: { field: FillField; value: string }[]): Promise<User>;
  /** Every account and song on the site. Only for administrators; rejects for anyone else. */
  adminOverview(): Promise<AdminOverview>;
  /** Looks up an account by its Artist ID. Rejects if nobody has signed up with it. */
  artist(artistId: string): Promise<ArtistCard>;
}

export const PROFILE_FIELDS: (keyof Profile)[] = ['artistName', 'legalName', 'role', 'pro', 'ipi', 'publisher', 'publisherIpi', 'isni', 'phone'];
