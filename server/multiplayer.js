import 'dotenv/config';
import { WebSocketServer } from 'ws';
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { createServer } from 'node:http';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, resolve } from 'node:path';
import { OAuth2Client } from 'google-auth-library';
import { handleClashAiConverse, handleClashAiStatus } from '../api/_lib/clashAi.js';
const PORT = Number(process.env.PORT || 8081);
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID;
const FIREBASE_API_KEY = process.env.VITE_FIREBASE_API_KEY || '';
const FIREBASE_PROJECT_ID = process.env.VITE_FIREBASE_PROJECT_ID || '';
const profilesPath = resolve(process.env.ATOMIC_PROFILE_STORE || 'data/operator-profiles.json');
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);
let profiles = {};
let profileWrite = Promise.resolve();
/** Match rooms: roomKey -> Map(memberId -> { ws, name, team, state }). */
const rooms = new Map();
/** Squad parties: partyId -> { id, code, hostId, mode, mapKey, members: Map(ws -> memberData), invited: Set(ws), started } */
const parties = new Map();
/** Private custom rooms: code -> { code, password, hostId, mode, mapKey, hp, speed, jump, teamSize, maxPlayers, members: Set(ws) } */
const privateRooms = new Map();

function generateUniqueNumericCode(mapToCheck) {
  let code;
  let attempts = 0;
  do {
    code = String(randomInt(100000, 1000000));
    attempts++;
  } while (mapToCheck.has(code) && attempts < 1000);
  return code;
}

function getPrivateRoomOf(ws) {
  for (const pr of privateRooms.values()) {
    if (pr.members.has(ws)) return pr;
  }
  return null;
}

function createOrGetPrivateRoom(ws, mode = 'strike-squad', mapKey = 'dockyard') {
  const existing = getPrivateRoomOf(ws);
  if (existing) return existing;
  const code = generateUniqueNumericCode(privateRooms);
  const room = {
    code,
    password: '',
    hostId: ws.id,
    mode,
    mapKey,
    hp: 200,
    speed: 1,
    jump: 1,
    teamSize: 4,
    maxPlayers: 16,
    members: new Set([ws]),
    chat: [],
  };
  privateRooms.set(code, room);
  return room;
}

function sanitizePrivateRoom(r) {
  if (!r) return null;
  return {
    code: r.code,
    hostId: r.hostId,
    mode: r.mode,
    mapKey: r.mapKey,
    hp: r.hp,
    speed: r.speed,
    jump: r.jump,
    teamSize: r.teamSize,
    maxPlayers: r.maxPlayers,
    hasPassword: !!r.password,
    members: [...r.members].map((w) => ({
      id: w.id,
      name: w.playerName || 'OPERATOR',
      isHost: w.id === r.hostId,
    })),
  };
}

function sanitizeParty(party) {
  if (!party) return null;
  const members = [];
  for (const [memberWs, data] of party.members.entries()) {
    members.push({
      id: memberWs.id,
      name: data.name || memberWs.playerName || 'OPERATOR',
      level: data.level || 1,
      avatar: data.avatar || 'recon',
      weapon: data.weapon || 'm4',
      ready: memberWs.id === party.hostId ? true : !!data.ready,
      isHost: memberWs.id === party.hostId,
    });
  }
  return {
    id: party.id,
    code: party.code,
    hostId: party.hostId,
    mode: party.mode || 'br',
    mapKey: party.mapKey || 'ashfall',
    members,
    maxSize: 4,
  };
}

function broadcastParty(party) {
  if (!party) return;
  const summary = sanitizeParty(party);
  for (const memberWs of party.members.keys()) {
    send(memberWs, { type: 'party-update', party: summary });
  }
}

function getPartyOf(ws) {
  for (const party of parties.values()) {
    if (party.members.has(ws)) return party;
  }
  return null;
}

function createOrGetParty(ws, defaultMode = 'br', defaultMap = 'ashfall') {
  let existing = getPartyOf(ws);
  if (existing) return existing;

  const id = randomUUID().slice(0, 8).toUpperCase();
  const code = `AF-${Math.floor(1000 + Math.random() * 9000)}`;
  const party = {
    id,
    code,
    room: `PARTY_${id}`,
    hostId: ws.id,
    mode: defaultMode,
    mapKey: defaultMap,
    members: new Map(),
    invited: new Set(),
    started: false,
  };
  party.members.set(ws, {
    name: ws.playerName || 'OPERATOR',
    level: ws.playerLevel || 1,
    avatar: 'recon',
    weapon: ws.equippedWeapon || 'm4',
    ready: true,
  });
  parties.set(id, party);
  return party;
}
/** Online operators by lower-cased callsign -> ws. */
const onlineNames = new Map();
/** Online operators by lower-cased UID -> ws. */
const onlineByUid = new Map();
try { profiles = JSON.parse(await readFile(profilesPath, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') console.error('Unable to read operator profiles:', error.message); }

function reply(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(data));
}
async function bodyJson(req) {
  let body = '';
  for await (const chunk of req) { body += chunk; if (body.length > 16_384) throw new Error('Request too large'); }
  return JSON.parse(body || '{}');
}
async function verifiedGoogleUser(credential) {
  if (!GOOGLE_CLIENT_ID) throw Object.assign(new Error('Google sign-in is not configured. Set GOOGLE_CLIENT_ID.'), { status: 503 });
  if (typeof credential !== 'string' || credential.length > 12_000) throw Object.assign(new Error('Invalid Google credential.'), { status: 400 });
  const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
  const payload = ticket.getPayload();
  if (!payload?.sub || !payload.email_verified) throw Object.assign(new Error('Google account could not be verified.'), { status: 401 });
  return { id: payload.sub, email: payload.email || '', picture: payload.picture || '', googleName: payload.name || '' };
}
async function verifiedFirebasePlayer(idToken, requestedName) {
  if (!FIREBASE_API_KEY || !FIREBASE_PROJECT_ID) throw Object.assign(new Error('Firebase multiplayer identity is not configured.'), { status: 503 });
  if (typeof idToken !== 'string' || idToken.length > 12_000) throw Object.assign(new Error('Invalid Firebase sign-in token.'), { status: 400 });
  const lookup = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_API_KEY)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken }),
  });
  const authData = await lookup.json();
  const user = authData?.users?.[0];
  if (!lookup.ok || !user?.localId) throw Object.assign(new Error('Firebase sign-in expired. Sign in again.'), { status: 401 });
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(FIREBASE_PROJECT_ID)}/databases/(default)/documents/players/${encodeURIComponent(user.localId)}?key=${encodeURIComponent(FIREBASE_API_KEY)}`;
  const response = await fetch(url, { headers: { authorization: `Bearer ${idToken}` } });
  const document = await response.json();
  const fields = document?.fields || {};
  const profileName = fields.nickname?.stringValue || '';
  const savedUid = fields.uid?.stringValue || '';
  if (!response.ok || savedUid !== user.localId || profileName.toLocaleLowerCase() !== String(requestedName || '').toLocaleLowerCase()) {
    throw Object.assign(new Error('Finish player setup or sign in again to use this callsign.'), { status: 401 });
  }
  return { id: user.localId, name: profileName, email: user.email || '', picture: user.photoUrl || '' };
}
async function saveProfiles() {
  const tmp = `${profilesPath}.tmp`;
  await mkdir(dirname(profilesPath), { recursive: true });
  await writeFile(tmp, JSON.stringify(profiles, null, 2), { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, profilesPath);
}
const ADMIN_CODE_SALT = 'atomic-frontline-admin-v1:';
const DEFAULT_ADMIN_CODE_HASH = 'b4e5359e6bc03c9587aaa3d100ba22d92664c1fde934e83df278a75cbbfa419b';
const LOCAL_ADMIN_HMAC_SECRET = process.env.LOCAL_ADMIN_SECRET || randomBytes(32).toString('hex');
const localBuildsMetaPath = resolve('data/local-builds.json');
const OFFICIAL_BUILD_SLOTS = {
  android: { dir: resolve('dist-android'), defaultFile: 'Atomic Frontline-1.0.0.apk', ext: '.apk', contentType: 'application/vnd.android.package-archive' },
  'pc-installer': { dir: resolve('dist-electron'), defaultFile: 'Atomic Frontline Setup 1.0.0.exe', ext: '.exe', contentType: 'application/vnd.microsoft.portable-executable' },
  'pc-portable': { dir: resolve('dist-electron'), defaultFile: 'Atomic Frontline-1.0.0-Portable.exe', ext: '.exe', contentType: 'application/vnd.microsoft.portable-executable' },
};

async function readLocalBuildsMeta() {
  try {
    return JSON.parse(await readFile(localBuildsMetaPath, 'utf8'));
  } catch {
    return {};
  }
}

async function writeLocalBuildsMeta(meta) {
  await mkdir(dirname(localBuildsMetaPath), { recursive: true });
  const tmp = `${localBuildsMetaPath}.tmp`;
  await writeFile(tmp, JSON.stringify(meta, null, 2), 'utf8');
  await rename(tmp, localBuildsMetaPath);
}

async function resolveOfficialBuildFile(slot) {
  const spec = OFFICIAL_BUILD_SLOTS[slot];
  if (!spec) return null;
  const meta = await readLocalBuildsMeta();
  const entry = meta[slot];
  if (entry?.disabled) return null;
  const fileName = entry?.fileName ? basename(entry.fileName) : spec.defaultFile;
  if (extname(fileName).toLowerCase() !== spec.ext) return null;
  const fullPath = resolve(spec.dir, fileName);
  if (!fullPath.startsWith(spec.dir)) return null;
  try {
    const info = await stat(fullPath);
    if (!info.isFile() || info.size <= 0) return null;
    return {
      slot,
      fileName,
      fullPath,
      sizeBytes: info.size,
      updatedAt: info.mtime.toISOString(),
      version: entry?.version || '1.0.0',
      contentType: spec.contentType,
      downloadUrl: `/api/builds/download/${encodeURIComponent(slot)}`,
    };
  } catch {
    return null;
  }
}

async function verifiedFirebaseToken(idToken) {
  if (!FIREBASE_API_KEY) throw Object.assign(new Error('Firebase Web API key is not configured.'), { status: 503 });
  if (typeof idToken !== 'string' || idToken.length > 12_000) throw Object.assign(new Error('Invalid Firebase sign-in token.'), { status: 400 });
  const idHost = process.env.FIREBASE_AUTH_EMULATOR_HOST
    ? `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com`
    : 'https://identitytoolkit.googleapis.com';
  const lookup = await fetch(`${idHost}/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_API_KEY)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken }),
  });
  const authData = await lookup.json();
  const user = authData?.users?.[0];
  if (!lookup.ok || !user?.localId) throw Object.assign(new Error('Sign-in expired. Please sign in again.'), { status: 401 });
  return { uid: user.localId, email: user.email || '' };
}

function signHmacPayload(payloadObj, ttlMs) {
  const exp = Date.now() + ttlMs;
  const payload = Buffer.from(JSON.stringify({ ...payloadObj, exp })).toString('base64url');
  const sig = createHmac('sha256', LOCAL_ADMIN_HMAC_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyHmacToken(rawToken) {
  const raw = String(rawToken || '');
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = createHmac('sha256', LOCAL_ADMIN_HMAC_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data?.uid || !data?.exp || data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function signLocalAdminToken(uid, email) {
  return signHmacPayload({ uid, email, role: 'admin' }, 8 * 60 * 60 * 1000);
}

function verifyLocalAdminHeader(req) {
  const data = verifyHmacToken(req.headers['x-admin-session']);
  if (!data || data.role !== 'admin') return null;
  return data;
}

function signDownloadTicket(uid, slot) {
  return signHmacPayload({ uid, slot, role: 'download' }, 5 * 60 * 1000);
}

function signGameSessionToken(uid, email, sessionId) {
  return signHmacPayload({ uid, email, sessionId, role: 'play' }, 60 * 60 * 1000);
}

async function requireAuthenticatedUser(req) {
  const authHeader = String(req.headers.authorization || '');
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!idToken) throw Object.assign(new Error('Authentication required.'), { status: 401 });
  return verifiedFirebaseToken(idToken);
}

export async function handleApi(req, res) {
  const parsedUrl = new URL(req.url, 'http://localhost');
  const pathname = parsedUrl.pathname;
  if (pathname === '/api/clash-ai/status') {
    return handleClashAiStatus(req, res);
  }
  if (pathname === '/api/clash-ai/converse') {
    return handleClashAiConverse(req, res);
  }
  if (req.method === 'GET' && pathname === '/api/builds/local') {
    const slots = ['android', 'pc-installer', 'pc-portable'];
    const result = {};
    for (const s of slots) {
      const resolved = await resolveOfficialBuildFile(s);
      if (resolved) {
        result[s] = {
          slot: resolved.slot,
          fileName: resolved.fileName,
          sizeBytes: resolved.sizeBytes,
          updatedAt: resolved.updatedAt,
          version: resolved.version,
          downloadUrl: resolved.downloadUrl,
        };
      }
    }
    return reply(res, 200, { builds: result });
  }
  if (req.method === 'POST' && pathname === '/api/game/session') {
    try {
      const user = await requireAuthenticatedUser(req);
      const sessionId = randomUUID();
      const sessionToken = signGameSessionToken(user.uid, user.email, sessionId);
      return reply(res, 200, {
        authorized: true,
        uid: user.uid,
        email: user.email,
        sessionId,
        sessionToken,
        expiresAt: Date.now() + 60 * 60 * 1000,
      });
    } catch (err) {
      return reply(res, err.status || 401, { error: err.message || 'Authentication required to start gameplay.' });
    }
  }
  if (req.method === 'GET' && pathname === '/api/game/session/verify') {
    const token = String(req.headers['x-game-session'] || parsedUrl.searchParams.get('session') || '');
    const verified = verifyHmacToken(token);
    if (!verified || verified.role !== 'play') {
      return reply(res, 401, { authorized: false, error: 'Valid authenticated game session required.' });
    }
    return reply(res, 200, { authorized: true, uid: verified.uid, sessionId: verified.sessionId, expiresAt: verified.exp });
  }
  if (req.method === 'POST' && pathname === '/api/builds/ticket') {
    try {
      const user = await requireAuthenticatedUser(req);
      const input = await bodyJson(req);
      const slot = String(input?.slot || '').trim();
      const resolved = await resolveOfficialBuildFile(slot);
      if (!resolved) return reply(res, 404, { error: 'Requested build file is not available.' });
      const ticket = signDownloadTicket(user.uid, slot);
      return reply(res, 200, {
        slot,
        fileName: resolved.fileName,
        sizeBytes: resolved.sizeBytes,
        downloadUrl: `/api/builds/download/${encodeURIComponent(slot)}?ticket=${encodeURIComponent(ticket)}`,
      });
    } catch (err) {
      return reply(res, err.status || 401, { error: err.message || 'Sign in required to download builds.' });
    }
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/api/builds/download/')) {
    const slot = decodeURIComponent(pathname.slice('/api/builds/download/'.length));
    const ticket = parsedUrl.searchParams.get('ticket');
    const ticketData = ticket ? verifyHmacToken(ticket) : null;
    if (!ticketData || ticketData.role !== 'download' || ticketData.slot !== slot) {
      try {
        await requireAuthenticatedUser(req);
      } catch (err) {
        return reply(res, err.status || 401, { error: 'Authentication required to download game builds.' });
      }
    }
    const resolved = await resolveOfficialBuildFile(slot);
    if (!resolved) return reply(res, 404, { error: 'Build file not available.' });
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (m) {
        const start = m[1] ? Number.parseInt(m[1], 10) : 0;
        const end = m[2] ? Math.min(Number.parseInt(m[2], 10), resolved.sizeBytes - 1) : resolved.sizeBytes - 1;
        if (!Number.isNaN(start) && !Number.isNaN(end) && start <= end && start < resolved.sizeBytes) {
          res.writeHead(206, {
            'content-type': resolved.contentType,
            'content-range': `bytes ${start}-${end}/${resolved.sizeBytes}`,
            'accept-ranges': 'bytes',
            'content-length': String(end - start + 1),
            'content-disposition': `attachment; filename="${resolved.fileName.replace(/"/g, '')}"`,
            'cache-control': 'no-cache',
          });
          if (req.method === 'HEAD') return res.end();
          createReadStream(resolved.fullPath, { start, end }).pipe(res);
          return;
        }
      }
    }
    res.writeHead(200, {
      'content-type': resolved.contentType,
      'accept-ranges': 'bytes',
      'content-length': String(resolved.sizeBytes),
      'content-disposition': `attachment; filename="${resolved.fileName.replace(/"/g, '')}"`,
      'cache-control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    createReadStream(resolved.fullPath).pipe(res);
    return;
  }
  if (req.method === 'POST' && pathname === '/api/admin/verify-code') {
    try {
      const authHeader = String(req.headers.authorization || '');
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const user = await verifiedFirebaseToken(idToken);
      const input = await bodyJson(req);
      const submitted = String(input?.code || '').trim();
      if (!submitted || submitted.length > 64) return reply(res, 400, { error: 'Invalid admin access code.' });
      const expectedHex = process.env.ADMIN_ACCESS_CODE
        ? createHash('sha256').update(ADMIN_CODE_SALT + process.env.ADMIN_ACCESS_CODE).digest('hex')
        : DEFAULT_ADMIN_CODE_HASH;
      const expectedBuf = Buffer.from(expectedHex, 'hex');
      const actualBuf = createHash('sha256').update(ADMIN_CODE_SALT + submitted).digest();
      if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
        return reply(res, 403, { error: 'Invalid admin access code.' });
      }
      return reply(res, 200, {
        authorized: true,
        uid: user.uid,
        sessionToken: signLocalAdminToken(user.uid, user.email),
      });
    } catch (err) {
      return reply(res, err.status || 401, { error: err.message || 'Verification failed.' });
    }
  }
  if (req.method === 'POST' && pathname.startsWith('/api/admin/upload-build/')) {
    const adminSession = verifyLocalAdminHeader(req);
    if (!adminSession) return reply(res, 403, { error: 'Administrator authorization required.' });
    const slot = decodeURIComponent(pathname.slice('/api/admin/upload-build/'.length));
    const spec = OFFICIAL_BUILD_SLOTS[slot];
    if (!spec) return reply(res, 400, { error: 'Invalid build slot.' });
    const rawName = String(req.headers['x-file-name'] || spec.defaultFile);
    const safeName = basename(rawName).replace(/[^\w.\- ]+/g, '_');
    if (extname(safeName).toLowerCase() !== spec.ext) return reply(res, 400, { error: `File must be ${spec.ext}` });
    const version = String(req.headers['x-build-version'] || '1.0.0').slice(0, 32);
    await mkdir(spec.dir, { recursive: true });
    const dest = resolve(spec.dir, safeName);
    const tmp = `${dest}.uploading-${Date.now()}`;
    try {
      await new Promise((ok, failWrite) => {
        const ws = createWriteStream(tmp);
        req.pipe(ws);
        ws.on('finish', ok);
        ws.on('error', failWrite);
        req.on('error', failWrite);
      });
      await rename(tmp, dest);
      const info = await stat(dest);
      const meta = await readLocalBuildsMeta();
      meta[slot] = { fileName: safeName, version, sizeBytes: info.size, disabled: false, updatedAt: new Date().toISOString() };
      await writeLocalBuildsMeta(meta);
      return reply(res, 200, {
        slot,
        fileName: safeName,
        version,
        sizeBytes: info.size,
        downloadUrl: `/api/builds/download/${encodeURIComponent(slot)}`,
      });
    } catch (err) {
      return reply(res, 500, { error: err.message || 'Build upload failed.' });
    }
  }
  if (req.method === 'DELETE' && pathname.startsWith('/api/admin/build/')) {
    const adminSession = verifyLocalAdminHeader(req);
    if (!adminSession) return reply(res, 403, { error: 'Administrator authorization required.' });
    const slot = decodeURIComponent(pathname.slice('/api/admin/build/'.length));
    if (!OFFICIAL_BUILD_SLOTS[slot]) return reply(res, 400, { error: 'Invalid build slot.' });
    const meta = await readLocalBuildsMeta();
    meta[slot] = { ...(meta[slot] || {}), disabled: true };
    await writeLocalBuildsMeta(meta);
    return reply(res, 200, { slot, disabled: true });
  }
  if (req.method === 'GET' && pathname === '/api/config') return reply(res, 200, { googleClientId: GOOGLE_CLIENT_ID || '' });
  if (req.method === 'GET' && pathname === '/api/players/search') {
    const q = (new URL(req.url, 'http://localhost').searchParams.get('q') || '').trim().toLowerCase();
    if (!q || q.length < 2) return reply(res, 200, { results: [] });
    const matches = [];
    for (const [id, prof] of Object.entries(profiles)) {
      const uidMatch = id.toLowerCase() === q || id.toLowerCase().includes(q);
      const nameMatch = prof.name && prof.name.toLowerCase().includes(q);
      if (uidMatch || nameMatch) {
        const wsOnline = onlineByUid.get(id.toLowerCase()) || (prof.name ? onlineNames.get(prof.name.toLowerCase()) : null);
        matches.push({
          uid: id,
          id,
          name: prof.name || 'OPERATOR',
          isOnline: !!wsOnline,
          inMatch: !!wsOnline?.room,
          level: prof.stats?.wins ? Math.max(1, Math.floor(prof.stats.wins / 2) + 1) : 1,
        });
      }
    }
    for (const [uidKey, ws] of onlineByUid.entries()) {
      const uidMatch = uidKey.includes(q);
      const nameMatch = (ws.playerName || '').toLowerCase().includes(q);
      if ((uidMatch || nameMatch) && !matches.some((m) => (m.uid || '').toLowerCase() === uidKey || m.name.toLowerCase() === (ws.playerName || '').toLowerCase())) {
        matches.push({
          uid: ws.uid || ws.id,
          id: ws.uid || ws.id,
          name: ws.playerName || 'OPERATOR',
          isOnline: true,
          inMatch: !!ws.room,
          level: ws.playerLevel || 1,
        });
      }
    }
    return reply(res, 200, { results: matches.slice(0, 10) });
  }
  if (req.method !== 'POST' || !['/api/auth/google', '/api/profile/name'].includes(pathname)) return reply(res, 404, { error: 'Not found' });
  try {
    const input = await bodyJson(req);
    if (req.url.startsWith('/api/auth/google')) {
      const user = await verifiedGoogleUser(input.credential);
      let profile = profiles[user.id];
      if (!profile) profile = { id: user.id, name: '', createdAt: new Date().toISOString(), stats: { matches: 0, wins: 0, kills: 0 } };
      profile.email = user.email; profile.picture = user.picture; profile.googleName = user.googleName; profile.lastLoginAt = new Date().toISOString();
      profiles[user.id] = profile;
      profileWrite = profileWrite.then(saveProfiles);
      await profileWrite;
      return reply(res, 200, { profile, needsName: !profile.name });
    }
    const user = await verifiedGoogleUser(input.credential);
    const name = String(input.name || '').trim().replace(/\s+/g, '_');
    if (!/^[\p{L}\p{N}_-]{3,20}$/u.test(name)) return reply(res, 400, { error: 'Choose a callsign of 3–20 letters, numbers, underscores, or hyphens.' });
    const existing = Object.values(profiles).find(p => p.name?.toLocaleLowerCase() === name.toLocaleLowerCase() && p.id !== user.id);
    if (existing) return reply(res, 409, { error: 'That callsign is already in use. Try another one.' });
    const profile = profiles[user.id];
    if (!profile) return reply(res, 401, { error: 'Sign in with Google first.' });
    profile.name = name;
    profileWrite = profileWrite.then(saveProfiles);
    await profileWrite;
    return reply(res, 200, { profile });
  } catch (error) {
    console.warn('Operator authentication request rejected:', error.message);
    return reply(res, error.status || (error instanceof SyntaxError ? 400 : 401), { error: error.status === 503 ? error.message : error.status === 400 ? error.message : 'Google sign-in could not be verified. Please try again.' });
  }
}
/** Sends a JSON message to one socket, if it is still open. */
function send(ws, message) {
  if (!ws || ws.readyState !== 1) return;
  try { ws.send(JSON.stringify(message)); } catch { /* socket closed mid-send */ }
}

/** Broadcasts to every member of a room. `except` is skipped (the sender already has the state). */
function broadcast(roomKey, message, except = null) {
  const room = rooms.get(roomKey);
  if (!room) return;
  for (const member of room.values()) {
    if (member.ws === except) continue;
    send(member.ws, message);
  }
}

/** Sends the roster of online operators to everyone. */
function broadcastOnline() {
  const players = [];
  for (const [key, ws] of onlineNames.entries()) {
    if (ws.readyState !== 1) continue;
    players.push({ name: ws.playerName || key, uid: ws.uid || ws.id, room: ws.room || null });
  }
  const payload = { type: 'online-list', players };
  for (const ws of onlineNames.values()) send(ws, payload);
}

/** Removes a socket from its active match room and notifies remaining peers. */
function leaveRoom(ws) {
  if (!ws?.room) return;
  const roomKey = ws.room;
  const r = rooms.get(roomKey);
  ws.room = null;
  if (!r) return;
  r.delete(ws.id);
  if (r.hostId === ws.id) r.hostId = r.keys().next().value || null;
  broadcast(roomKey, { type: 'peer-left', id: ws.id, count: r.size, hostId: r.hostId });
  if (!r.size) rooms.delete(roomKey);
}

/**
 * Puts a socket into a match room and tells everyone about it. The room keeps a map of member id -> member
 * (ws, name, team, state), so the relay can broadcast state/shot/down messages without the clients polling.
 */
function joinRoom(ws, roomKey, name, mode = 'tdm', mapKey = 'dockyard', forcedTeam = null) {
  if (ws.room) leaveRoom(ws);
  let room = rooms.get(roomKey);
  if (!room) {
    room = new Map();
    room.mode = mode;
    room.mapKey = String(mapKey || 'dockyard').trim() || 'dockyard';
    room.hostId = null;
    rooms.set(roomKey, room);
  }
  if (room.size >= 8) { send(ws, { type: 'error', message: 'That match is full.' }); return; }
  // Balance the teams so a match does not start 6 vs 1, unless a squad co-op team is requested.
  let team = 0;
  if (forcedTeam === 0 || forcedTeam === 1) {
    team = forcedTeam;
  } else {
    let count0 = 0, count1 = 0;
    for (const m of room.values()) { if (m.team === 0) count0++; else count1++; }
    team = count0 <= count1 ? 0 : 1;
  }
  const member = { ws, name: name || ws.playerName || 'OPERATOR', team, state: null };
  room.set(ws.id, member);
  ws.room = roomKey;
  if (!room.hostId) room.hostId = ws.id;
  // The roster lists the OTHER members: the client builds an avatar for every entry, and it already has its own.
  const roster = [...room.entries()].filter(([id]) => id !== ws.id).map(([id, m]) => ({ id, name: m.name, team: m.team }));
  send(ws, {
    type: 'joined', room: roomKey, hostId: room.hostId, count: room.size, team,
    mode: room.mode, mapKey: room.mapKey, roster,
  });
  broadcast(roomKey, { type: 'peer-joined', id: ws.id, name: member.name, team, count: room.size, hostId: room.hostId }, ws);
}

const attachedRelays = new WeakMap();
export function attachMultiplayer(server) {
  const attached = attachedRelays.get(server);
  if (attached) return attached;
  // Vite and the relay share one HTTP server in development. A ws server configured with
  // `{ server, path }` installs its own upgrade listener and rejects Vite's root HMR socket
  // before Vite can handle it. Route only this relay path and leave every other upgrade alone.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16_384 });
  const onUpgrade = (request, socket, head) => {
    let pathname;
    try { pathname = new URL(request.url || '/', 'http://localhost').pathname; }
    catch { return; }
    if (pathname !== '/multiplayer') return;
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
  };
  server.on('upgrade', onUpgrade);
  attachedRelays.set(server, wss);
  wss.on('connection', ws => {
    ws.id = randomUUID().slice(0, 8).toUpperCase(); ws.room = null;
    send(ws, { type: 'welcome', id: ws.id });
    ws.on('message', async raw => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.type === 'identify') {
        let name = String(m.name || '').trim().replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_-]/gu, '').slice(0, 20);
        if (name.length < 3) return send(ws, { type: 'error', message: 'Choose a callsign with at least 3 characters.' });
        if (m.credential && m.provider !== 'guest') {
          let user;
          if (m.provider === 'firebase') {
            try { user = await verifiedFirebasePlayer(m.credential, name); }
            catch (error) { return send(ws, { type: 'error', message: error.status === 503 ? error.message : error.status === 401 ? error.message : 'Firebase account verification failed. Sign in again.' }); }
            ws.userId = user.id; name = user.name;
          } else {
            try { user = await verifiedGoogleUser(m.credential); }
            catch { return send(ws, { type: 'error', message: 'Google account verification failed. Sign in again.' }); }
            const profile = profiles[user.id];
            const profileName = String(profile?.name || '').replace(/\s+/g, '_');
            if (!profileName || profileName.toLowerCase() !== name.toLowerCase()) return send(ws, { type: 'error', message: 'Your Google account has no saved callsign. Finish account setup first.' });
            ws.userId = user.id; name = profileName;
          }
        } else {
          const claimed = Object.values(profiles).find(profile => profile.name?.replace(/\s+/g, '_').toLowerCase() === name.toLowerCase());
          if (claimed) name = `${name.slice(0, 15)}_${ws.id.slice(0, 3)}`;
          ws.userId = null;
        }
        const key = name.toLocaleLowerCase();
        const current = onlineNames.get(key);
        if (current && current !== ws) {
          name = `${name.slice(0, 15)}_${ws.id.slice(0, 3)}`;
        }
        const finalKey = name.toLocaleLowerCase();
        if (ws.playerKey && ws.playerKey !== finalKey && onlineNames.get(ws.playerKey) === ws) onlineNames.delete(ws.playerKey);
        const uidClean = String(m.uid || ws.userId || ws.id).trim().replace(/[^\w-]/g, '').slice(0, 24) || ws.id;
        const uidKey = uidClean.toLowerCase();
        if (ws.uidKey && ws.uidKey !== uidKey && onlineByUid.get(ws.uidKey) === ws) onlineByUid.delete(ws.uidKey);
        ws.uid = uidClean; ws.uidKey = uidKey;
        ws.playerName = name; ws.playerKey = finalKey; ws.playerLevel = m.level || 1; ws.equippedWeapon = m.weapon || 'm4';
        onlineNames.set(finalKey, ws);
        onlineByUid.set(uidKey, ws);

        const party = createOrGetParty(ws, m.mode || 'br', m.mapKey || 'ashfall');
        const mem = party.members.get(ws);
        if (mem) { mem.name = name; mem.level = ws.playerLevel; mem.weapon = ws.equippedWeapon; }
        const privRoom = createOrGetPrivateRoom(ws, m.mode || 'br', m.mapKey || 'ashfall');
        broadcastParty(party);
        send(ws, { type: 'private-created', room: sanitizePrivateRoom(privRoom) });
        broadcastOnline();
        return;
      }
      if (m.type === 'party-get') {
        const party = createOrGetParty(ws);
        send(ws, { type: 'party-update', party: sanitizeParty(party) });
        return;
      }
      if (m.type === 'party-join-code') {
        const raw = String(m.code || '').trim();
        const urlMatch = raw.match(/[?&](?:room|squad)=([A-Za-z0-9-]+)/i);
        const extracted = (urlMatch ? urlMatch[1] : raw).toUpperCase().replace(/\s+/g, '');
        const cleanDigits = extracted.replace(/[-_\s]/g, '');
        let foundParty = null;
        for (const p of parties.values()) {
          if (p.code.toUpperCase().replace(/[-_\s]/g, '') === cleanDigits) {
            foundParty = p;
            break;
          }
        }
        if (!foundParty) {
          // Cross-match private numeric rooms if player pasted a 6-digit private room code here
          let foundPriv = null;
          for (const r of privateRooms.values()) {
            if (r.code.toUpperCase().replace(/[-_\s]/g, '') === cleanDigits) { foundPriv = r; break; }
          }
          if (foundPriv) {
            const prev = getPrivateRoomOf(ws);
            if (prev && prev !== foundPriv) {
              prev.members.delete(ws);
              if (prev.members.size === 0) privateRooms.delete(prev.code);
            }
            foundPriv.members.add(ws);
            const summary = sanitizePrivateRoom(foundPriv);
            for (const memberWs of foundPriv.members) send(memberWs, { type: 'private-updated', room: summary });
            return;
          }
          return send(ws, { type: 'party-error', message: `Room code "${extracted}" not found or expired.` });
        }
        if (foundParty.members.size >= 4) {
          return send(ws, { type: 'party-error', message: 'Squad party is full (maximum 4 players).' });
        }
        const prevParty = getPartyOf(ws);
        if (prevParty && prevParty !== foundParty) {
          prevParty.members.delete(ws);
          if (prevParty.hostId === ws.id) {
            const nextHost = prevParty.members.keys().next().value;
            if (nextHost) prevParty.hostId = nextHost.id;
            else parties.delete(prevParty.id);
          }
          broadcastParty(prevParty);
        }
        foundParty.members.set(ws, {
          name: ws.playerName || 'OPERATOR',
          level: ws.playerLevel || 1,
          avatar: 'recon',
          weapon: ws.equippedWeapon || 'm4',
          ready: false,
        });
        broadcastParty(foundParty);
        return;
      }
      if (m.type === 'party-ready') {
        const party = getPartyOf(ws);
        if (party) {
          const mem = party.members.get(ws);
          if (mem) {
            mem.ready = ws.id === party.hostId ? true : !!m.ready;
            broadcastParty(party);
          }
        }
        return;
      }
      if (m.type === 'party-set-mode') {
        const party = getPartyOf(ws);
        if (party && party.hostId === ws.id) {
          const allowedModes = ['br', 'br-solo', 'br-duo', 'br-squad', 'strike', 'strike-squad', 'tdm', 'ffa', 'gungame', 'duel'];
          party.mode = allowedModes.includes(m.mode) ? m.mode : 'br';
          if (m.mapKey) party.mapKey = String(m.mapKey).trim() || party.mapKey;
          broadcastParty(party);
        }
        return;
      }
      if (m.type === 'party-set-weapon') {
        const party = getPartyOf(ws);
        ws.equippedWeapon = m.weapon || 'm4';
        if (party) {
          const mem = party.members.get(ws);
          if (mem) {
            mem.weapon = ws.equippedWeapon;
            broadcastParty(party);
          }
        }
        return;
      }
      if (m.type === 'party-kick') {
        const party = getPartyOf(ws);
        if (party && party.hostId === ws.id) {
          let targetWs = null;
          for (const memberWs of party.members.keys()) {
            if (memberWs.id === m.targetId) {
              targetWs = memberWs;
              break;
            }
          }
          if (targetWs && targetWs !== ws) {
            party.members.delete(targetWs);
            broadcastParty(party);
            const newParty = createOrGetParty(targetWs);
            send(targetWs, { type: 'party-kicked', message: 'You were removed from the squad.' });
            send(targetWs, { type: 'party-update', party: sanitizeParty(newParty) });
          }
        }
        return;
      }
      if (m.type === 'party-leave') {
        const party = getPartyOf(ws);
        if (party) {
          party.members.delete(ws);
          if (party.hostId === ws.id) {
            const nextHost = party.members.keys().next().value;
            if (nextHost) party.hostId = nextHost.id;
            else parties.delete(party.id);
          }
          broadcastParty(party);
        }
        const newSolo = createOrGetParty(ws);
        send(ws, { type: 'party-update', party: sanitizeParty(newSolo) });
        return;
      }
      if (m.type === 'party-start') {
        const party = getPartyOf(ws);
        if (party && party.hostId === ws.id) {
          const mode = party.mode || 'br';
          const mapKey = party.mapKey || 'ashfall';
          const matchRoom = `MATCH_${mode.toUpperCase()}_${party.code}_${Date.now().toString(36).slice(-4)}`;
          const isCoopSquad = mode === 'br' || mode.startsWith('br-') || mode === 'strike' || mode === 'strike-squad';
          // Put every squad member into the shared match room first so room roster & peer sync are ready immediately.
          for (const [memberWs, data] of party.members.entries()) {
            joinRoom(memberWs, matchRoom, data?.name || memberWs.playerName, mode, mapKey, isCoopSquad ? 0 : null);
          }
          const payload = {
            type: 'party-match-start',
            room: matchRoom,
            mode,
            mapKey,
          };
          for (const memberWs of party.members.keys()) {
            send(memberWs, payload);
          }
        }
        return;
      }
      if (m.type === 'leave-room') {
        leaveRoom(ws);
        broadcastOnline();
        return;
      }
      if (m.type === 'private-get') {
        const privRoom = createOrGetPrivateRoom(ws, m.mode || 'br', m.mapKey || 'ashfall');
        send(ws, { type: 'private-created', room: sanitizePrivateRoom(privRoom) });
        return;
      }
      if (m.type === 'private-create') {
        const old = getPrivateRoomOf(ws);
        if (old && old.hostId === ws.id) privateRooms.delete(old.code);
        else if (old) old.members.delete(ws);
        const code = generateUniqueNumericCode(privateRooms);
        const allowedModes = ['br', 'br-solo', 'br-duo', 'br-squad', 'strike', 'strike-squad', 'tdm', 'ffa', 'gungame', 'duel'];
        const mode = allowedModes.includes(m.mode) ? m.mode : 'strike-squad';
        const mapKey = String(m.mapKey || (mode.startsWith('br') ? 'ashfall' : 'dockyard')).trim() || 'dockyard';
        const room = {
          code,
          password: String(m.password || '').trim(),
          hostId: ws.id,
          mode,
          mapKey,
          hp: Math.max(100, Math.min(300, Number(m.hp) || 200)),
          speed: Math.max(0.75, Math.min(1.25, Number(m.speed) || 1)),
          jump: Math.max(0.75, Math.min(1.25, Number(m.jump) || 1)),
          teamSize: Math.max(1, Math.min(4, Number(m.teamSize) || 4)),
          maxPlayers: Math.max(2, Math.min(32, Number(m.maxPlayers) || 16)),
          members: new Set([ws]),
          chat: [],
        };
        privateRooms.set(code, room);
        send(ws, { type: 'private-created', room: sanitizePrivateRoom(room) });
        return;
      }
      if (m.type === 'room-chat') {
        const text = String(m.text || '').trim().slice(0, 240);
        if (!text) return;
        const msg = {
          type: 'room-chat',
          from: ws.playerName || 'OPERATOR',
          uid: ws.uid || ws.id,
          text,
          ts: Date.now(),
        };
        const priv = (m.code ? privateRooms.get(String(m.code).trim().toUpperCase()) : null) || getPrivateRoomOf(ws);
        if (priv && priv.members.has(ws)) {
          for (const memberWs of priv.members) send(memberWs, msg);
          return;
        }
        const party = getPartyOf(ws);
        if (party && party.members.has(ws)) {
          for (const memberWs of party.members.keys()) send(memberWs, msg);
          return;
        }
        if (ws.room && rooms.has(ws.room)) {
          for (const mem of rooms.get(ws.room).values()) send(mem.ws, msg);
          return;
        }
        send(ws, msg);
        return;
      }
      if (m.type === 'private-join') {
        const raw = String(m.code || '').trim();
        const urlMatch = raw.match(/[?&](?:room|squad)=([A-Za-z0-9-]+)/i);
        const code = (urlMatch ? urlMatch[1] : raw).toUpperCase().replace(/\s+/g, '');
        const cleanDigits = code.replace(/[-_\s]/g, '');
        let found = null;
        for (const r of privateRooms.values()) {
          if (r.code.toUpperCase().replace(/[-_\s]/g, '') === cleanDigits) { found = r; break; }
        }
        if (!found) {
          // Cross-match Squad party codes too in case user entered AF-XXXX
          for (const p of parties.values()) {
            if (p.code.toUpperCase().replace(/[-_\s]/g, '') === cleanDigits) {
              const oldParty = getPartyOf(ws);
              if (oldParty && oldParty !== p) {
                oldParty.members.delete(ws);
                if (oldParty.hostId === ws.id) {
                  const nh = oldParty.members.keys().next().value;
                  if (nh) oldParty.hostId = nh.id; else parties.delete(oldParty.id);
                }
                broadcastParty(oldParty);
              }
              p.members.set(ws, { name: ws.playerName || 'OPERATOR', level: ws.playerLevel || 1, avatar: 'recon', weapon: ws.equippedWeapon || 'm4', ready: true });
              broadcastParty(p);
              return;
            }
          }
          return send(ws, { type: 'private-error', message: `Private Room "${code}" not available / not found.` });
        }
        if (found.password && found.password !== String(m.password || '').trim()) {
          return send(ws, { type: 'private-error', message: 'Incorrect room password.' });
        }
        if (found.members.size >= found.maxPlayers) {
          return send(ws, { type: 'private-error', message: 'Private room is full.' });
        }
        const prev = getPrivateRoomOf(ws);
        if (prev && prev !== found) {
          prev.members.delete(ws);
          if (prev.members.size === 0) privateRooms.delete(prev.code);
          else {
            if (prev.hostId === ws.id) prev.hostId = prev.members.values().next().value.id;
            const prevSummary = sanitizePrivateRoom(prev);
            for (const mw of prev.members) send(mw, { type: 'private-updated', room: prevSummary });
          }
        }
        found.members.add(ws);
        const summary = sanitizePrivateRoom(found);
        for (const memberWs of found.members) {
          send(memberWs, { type: 'private-updated', room: summary });
        }
        return;
      }
      if (m.type === 'private-start') {
        const code = String(m.code || '').trim().toUpperCase();
        const found = privateRooms.get(code);
        if (!found || found.hostId !== ws.id) return send(ws, { type: 'private-error', message: 'Only the room host can launch this private match.' });
        const allowedModes = ['br', 'br-solo', 'br-duo', 'br-squad', 'strike', 'strike-squad', 'tdm', 'ffa', 'gungame', 'duel'];
        if (m.mode && allowedModes.includes(m.mode)) found.mode = m.mode;
        if (m.mapKey) found.mapKey = String(m.mapKey).trim() || found.mapKey;
        const matchRoom = `PRIV_${found.mode.toUpperCase()}_${found.code}_${Date.now().toString(36).slice(-4)}`;
        const customSettings = { hp: found.hp, speed: found.speed, jump: found.jump, teamSize: found.teamSize, maxPlayers: found.maxPlayers };
        // In Battle Royale custom rooms put party on team 0 together vs bots; in PvP/Clash Squad/Duel balance teams so friends can verse each other!
        const forceCoop = found.mode === 'br' || found.mode.startsWith('br-');
        for (const memberWs of found.members) {
          joinRoom(memberWs, matchRoom, memberWs.playerName, found.mode, found.mapKey, forceCoop ? 0 : null);
        }
        const payload = {
          type: 'party-match-start',
          room: matchRoom,
          mode: found.mode,
          mapKey: found.mapKey,
          customSettings,
        };
        for (const memberWs of found.members) {
          send(memberWs, payload);
        }
        return;
      }
      if (m.type === 'friend-search') {
        const rawQuery = String(m.query || '').trim();
        const q = rawQuery.toLowerCase();
        if (!q || q.length < 2) {
          return send(ws, { type: 'friend-search-result', query: rawQuery, results: [], available: false, message: 'Enter at least 2 characters or a UID.' });
        }
        const results = [];
        const seenUids = new Set();
        for (const [uidKey, targetWs] of onlineByUid.entries()) {
          if (targetWs.readyState !== 1) continue;
          const uid = targetWs.uid || targetWs.id;
          const pname = targetWs.playerName || '';
          if (uidKey === q || uidKey.includes(q) || pname.toLowerCase() === q || pname.toLowerCase().includes(q)) {
            if (targetWs === ws) continue;
            seenUids.add(uidKey);
            results.push({
              uid,
              name: pname,
              level: targetWs.playerLevel || 1,
              isOnline: true,
              inMatch: !!targetWs.room,
              statusLabel: targetWs.room ? 'ONLINE · IN MATCH' : 'ONLINE · IN LOBBY',
            });
          }
        }
        for (const [id, prof] of Object.entries(profiles)) {
          const idLow = id.toLowerCase();
          if (seenUids.has(idLow) || idLow === (ws.uidKey || '')) continue;
          if (idLow === q || idLow.includes(q) || (prof.name || '').toLowerCase().includes(q)) {
            const live = onlineByUid.get(idLow);
            results.push({
              uid: id,
              name: prof.name || 'OPERATOR',
              level: prof.stats?.wins ? Math.max(1, Math.floor(prof.stats.wins / 2) + 1) : 1,
              isOnline: !!live,
              inMatch: !!live?.room,
              statusLabel: live?.room ? 'ONLINE · IN MATCH' : live ? 'ONLINE · IN LOBBY' : 'OFFLINE',
            });
          }
        }
        send(ws, {
          type: 'friend-search-result',
          query: rawQuery,
          results: results.slice(0, 8),
          available: results.length > 0,
          message: results.length > 0 ? `${results.length} real operator(s) found.` : `Operator "${rawQuery}" is NOT AVAILABLE.`,
        });
        return;
      }
      if (m.type === 'friend-request') {
        const targetUid = String(m.targetUid || '').trim().toLowerCase();
        const target = onlineByUid.get(targetUid);
        if (!target || target === ws || target.readyState !== 1) {
          return send(ws, { type: 'friend-error', message: 'Operator is currently offline or unavailable.' });
        }
        send(target, {
          type: 'friend-request-received',
          from: { uid: ws.uid || ws.id, name: ws.playerName || 'OPERATOR', level: ws.playerLevel || 1 },
        });
        send(ws, { type: 'friend-request-sent', to: target.playerName, uid: target.uid || target.id });
        return;
      }
      if (m.type === 'friend-accept') {
        const fromUid = String(m.fromUid || '').trim().toLowerCase();
        const requester = onlineByUid.get(fromUid);
        if (requester && requester.readyState === 1) {
          send(requester, { type: 'friend-accepted', friend: { uid: ws.uid || ws.id, name: ws.playerName || 'OPERATOR', level: ws.playerLevel || 1, isOnline: true, inMatch: !!ws.room } });
          send(ws, { type: 'friend-accepted', friend: { uid: requester.uid || requester.id, name: requester.playerName || 'OPERATOR', level: requester.playerLevel || 1, isOnline: true, inMatch: !!requester.room } });
        } else {
          send(ws, { type: 'friend-error', message: 'That operator went offline.' });
        }
        return;
      }
      if (m.type === 'party-invite') {
        const targetKey = String(m.to || '').trim().toLocaleLowerCase();
        const target = onlineByUid.get(targetKey) || onlineNames.get(targetKey);
        if (!ws.playerName) return send(ws, { type: 'error', message: 'Connect to the squad service first.' });
        if (!target || target === ws) return send(ws, { type: 'error', message: 'Friend is offline or unavailable.' });
        if (target.room) return send(ws, { type: 'error', message: `${target.playerName} is already in a match.` });
        const party = createOrGetParty(ws, m.mode || 'br', m.mapKey || 'ashfall');
        if (m.mode) party.mode = m.mode;
        if (m.mapKey) party.mapKey = m.mapKey;
        party.invited.add(target);
        send(target, { type: 'party-invitation', party: party.id, code: party.code, from: ws.playerName, mode: party.mode, mapKey: party.mapKey });
        send(ws, { type: 'party-invite-sent', to: target.playerName, party: party.id, code: party.code });
        return;
      }
      if (m.type === 'party-response') {
        const party = parties.get(String(m.party || ''));
        if (!party || !party.invited.has(ws)) return send(ws, { type: 'error', message: 'That squad invite has expired.' });
        party.invited.delete(ws);
        let hostWs = null;
        for (const memberWs of party.members.keys()) {
          if (memberWs.id === party.hostId) { hostWs = memberWs; break; }
        }
        if (!m.accept) { if (hostWs) send(hostWs, { type: 'party-declined', name: ws.playerName }); return; }
        if (!hostWs || hostWs.readyState !== 1) return send(ws, { type: 'error', message: 'The party host disconnected.' });
        const oldParty = getPartyOf(ws);
        if (oldParty && oldParty !== party) {
          oldParty.members.delete(ws);
          if (oldParty.hostId === ws.id) {
            const nextHost = oldParty.members.keys().next().value;
            if (nextHost) oldParty.hostId = nextHost.id;
            else parties.delete(oldParty.id);
          }
          broadcastParty(oldParty);
        }
        party.members.set(ws, {
          name: ws.playerName || 'OPERATOR',
          level: ws.playerLevel || 1,
          avatar: 'recon',
          weapon: ws.equippedWeapon || 'm4',
          ready: true,
        });
        broadcastParty(party);
        send(hostWs, { type: 'party-member-joined', name: ws.playerName });
        return;
      }
      if (m.type === 'quick-match' || m.type === 'random-match') {
        const sessionData = m.sessionToken ? verifyHmacToken(m.sessionToken) : null;
        if (!ws.userId && (!sessionData || sessionData.role !== 'play')) {
          return send(ws, { type: 'error', message: 'Authentication required to start an online match session.' });
        }
        const allowedModes = ['br', 'br-solo', 'br-duo', 'br-squad', 'strike', 'strike-squad', 'tdm', 'ffa', 'gungame', 'duel'];
        const mode = allowedModes.includes(m.mode) ? m.mode : 'tdm';
        const mapKey = m.mapKey || (mode.startsWith('br') ? 'ashfall' : 'dockyard');
        let foundRoom = null;
        for (const [key, r] of rooms.entries()) {
          if (key.startsWith(`PUB_${mode.toUpperCase()}_`) && r.size < 8) {
            foundRoom = key;
            break;
          }
        }
        if (!foundRoom) {
          foundRoom = `PUB_${mode.toUpperCase()}_${Math.floor(Math.random() * 900 + 100)}`;
        }
        const forceTeam = mode === 'br' || mode.startsWith('br-') ? 0 : null;
        joinRoom(ws, foundRoom, m.name || ws.playerName, mode, mapKey, forceTeam);
        return;
      }
      const room = rooms.get(ws.room), me = room?.get(ws.id); if (!me) return;
      if (m.type === 'state') { me.state = m.state; broadcast(ws.room, { type: 'state', id: ws.id, state: m.state, ts: Date.now() }, ws); }
      if (m.type === 'voice-ready') broadcast(ws.room, { type: 'voice-ready', id: ws.id }, ws);
      if (m.type === 'voice-active') broadcast(ws.room, { type: 'voice-active', id: ws.id, active: !!m.active }, ws);
      if (m.type === 'choose-mode' && ws.id === room.hostId && ['duel', 'tdm', 'ffa', 'gungame'].includes(m.mode)) {
        room.mode = m.mode;
        broadcast(ws.room, { type: 'match-mode', mode: m.mode, by: ws.id });
      }
      if (m.type === 'shot' && m.shot && ['origin','dir'].every(k=>Array.isArray(m.shot[k])&&m.shot[k].length===3&&m.shot[k].every(Number.isFinite))) broadcast(ws.room,{type:'shot',id:ws.id,team:me.team,shot:m.shot},ws);
      if (m.type === 'player-down' && typeof m.killer === 'string' && room.has(m.killer) && m.killer !== ws.id) broadcast(ws.room,{type:'player-down',victim:ws.id,killer:m.killer},ws);
      if (m.type === 'signal' && typeof m.to === 'string') { const target = room.get(m.to); if (target) send(target.ws, { type: 'signal', from: ws.id, signal: m.signal }); }
    });
    ws.on('close', () => {
      if (ws.playerKey && onlineNames.get(ws.playerKey) === ws) onlineNames.delete(ws.playerKey);
      if (ws.uidKey && onlineByUid.get(ws.uidKey) === ws) onlineByUid.delete(ws.uidKey);
      const party = getPartyOf(ws);
      if (party) {
        party.members.delete(ws);
        if (party.hostId === ws.id) {
          const nextHost = party.members.keys().next().value;
          if (nextHost) party.hostId = nextHost.id;
          else parties.delete(party.id);
        }
        broadcastParty(party);
      }
      for (const [id, p] of parties) {
        if (p.hostId === ws.id) { for (const invited of p.invited) send(invited, { type: 'party-expired' }); }
        else p.invited.delete(ws);
      }
      broadcastOnline();
      leaveRoom(ws);
      for (const [code, pr] of privateRooms.entries()) {
        if (pr.members.delete(ws)) {
          if (pr.members.size === 0) privateRooms.delete(code);
          else {
            if (pr.hostId === ws.id) pr.hostId = pr.members.values().next().value.id;
            const summary = sanitizePrivateRoom(pr);
            for (const w of pr.members) send(w, { type: 'private-updated', room: summary });
          }
        }
      }
    });
  });
  wss.on('close', () => server.off('upgrade', onUpgrade));
  return wss;
}
export const api = createServer(handleApi);
attachMultiplayer(api);

import { fileURLToPath } from 'node:url';
const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isDirectRun) {
  api.listen(PORT, '0.0.0.0', () => console.log(`Atomic Frontline API and multiplayer relay listening on :${PORT}`));
}
