import {parse, Kind, getIntrospectionQuery} from 'graphql';
import {setTimeout as delay} from 'node:timers/promises';

export const FIRST_PULL_NOTICE = "This copies [client]'s content from [service] to this computer. Only continue if your contract with the site owner allows you to keep a copy of its content on your computer. Delete it when the work ends.";
export const noticeFor = config => FIRST_PULL_NOTICE.replace('[client]', () => config.client).replace('[service]', 'Optimizely Graph');
export const INTROSPECTION = getIntrospectionQuery();
export class PullError extends Error {
  constructor(message, code = 'PULL_FAILED') { super(message); this.code = code; }
}

/** Source identities contain no paths, query strings or embedded credentials. */
export function remoteOrigin(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
        !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))) throw 0;
    return url.origin;
  } catch { throw new PullError('Remote must be an HTTPS origin without a path, query or credentials (HTTP is allowed only for a 127.0.0.1 test service).'); }
}

/** Defense at the last transport boundary: reads sharing POST with writes need AST validation. */
export function assertReadRequest(remote, method, address, body, mode = 'published') {
  const origin = remoteOrigin(remote); const url = new URL(address, origin);
  if (url.origin !== origin || url.username || url.password || url.hash) throw new PullError('Remote request is outside the read allowlist.');
  if (method === 'GET' && mode === 'drafts' && url.pathname === '/api/content/v3/types' &&
      [...url.searchParams.keys()].every(key => key === 'id') && url.searchParams.getAll('id').length === 1 && !body) return;
  if (method !== 'POST' || url.pathname !== '/content/v2' || url.search ||
      !body || typeof body.query !== 'string' || Object.keys(body).some(key => !['query', 'variables'].includes(key))) throw new PullError('Remote request is outside the read allowlist.');
  let ast;
  try { ast = parse(body.query); } catch { throw new PullError('Remote query is invalid.'); }
  const operations = ast.definitions.filter(def => def.kind === Kind.OPERATION_DEFINITION);
  if (operations.length !== 1 || operations[0].operation !== 'query' ||
      ast.definitions.some(def => ![Kind.OPERATION_DEFINITION, Kind.FRAGMENT_DEFINITION].includes(def.kind))) throw new PullError('Only one GraphQL query operation is allowed.');
}

/** The CLI alone owns this transport. No general-purpose remote request API is exposed. */
export function readClient({remote, mode = 'published', credentials, fetchImpl = fetch, intervalMs = 1000, timeoutMs = 10000, sleep = delay, now = Date.now}) {
  remote = remoteOrigin(remote);
  const present = value => typeof value === 'string' && value.length > 0;
  if (!['published', 'drafts'].includes(mode) || (mode === 'published' ? !present(credentials?.singleKey) : !present(credentials?.appKey) || !present(credentials?.secret))) throw new PullError('The developer credential is missing from Windows Credential Manager.');
  if (!Number.isFinite(intervalMs) || intervalMs < 1000 || !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw new PullError('Invalid pull rate or timeout.');
  const authorization = mode === 'published' ? `epi-single ${credentials.singleKey}` : `Basic ${Buffer.from(`${credentials.appKey}:${credentials.secret}`).toString('base64')}`;
  const sensitive = [...Object.values(credentials), authorization, authorization.split(' ')[1]].filter(value => typeof value === 'string' && value);
  const containsSensitive = value => typeof value === 'string' ? sensitive.some(secret => value.includes(secret))
    : Array.isArray(value) ? value.some(containsSensitive)
    : value && typeof value === 'object' ? Object.entries(value).some(([key, child]) => containsSensitive(key) || containsSensitive(child)) : false;
  let previous = -Infinity;
  async function request(method, path, body) {
    assertReadRequest(remote, method, path, body, mode);
    for (let attempt = 0; attempt < 3; attempt++) {
      await sleep(Math.max(0, intervalMs - (now() - previous))); previous = now();
      let response; let text;
      try {
        response = await fetchImpl(remote + path, {method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
          headers: {Authorization: authorization, ...(body ? {'Content-Type': 'application/json'} : {}), ...(mode === 'drafts' ? {'cg-include-expired': 'true'} : {})},
          ...(body ? {body: JSON.stringify(body)} : {})});
        // Bound the body as well as the connection; never include remote errors in diagnostics.
        const chunks = []; let bytes = 0;
        for await (const chunk of response.body ?? []) {
          bytes += chunk.length;
          if (bytes > 32 * 1024 * 1024) throw 0;
          chunks.push(chunk);
        }
        text = Buffer.concat(chunks).toString('utf8');
      } catch { throw new PullError('Remote unreachable, timed out, redirected, or response exceeded 32 MB. Last good local copy kept.'); }
      if ([401, 403].includes(response.status)) throw new PullError(`Remote refused access (HTTP ${response.status}). Check your own credential and permissions. Last good local copy kept.`);
      if (response.status === 429) {
        if (attempt === 2) throw new PullError('Remote rate limit (HTTP 429). Resume later; last good local copy kept.');
        const retry = response.headers.get('retry-after');
        const seconds = /^\d+(\.\d+)?$/.test(retry ?? '') ? Number(retry) * 1000 : Date.parse(retry) - now();
        const wait = Number.isFinite(seconds) ? Math.max(intervalMs, seconds) : intervalMs;
        if (wait > 60000) throw new PullError('Remote asks to retry after more than 60 seconds. Resume later; last good local copy kept.');
        await sleep(wait); continue;
      }
      if (!response.ok) throw new PullError(`Remote read failed (HTTP ${response.status}). Last good local copy kept.`);
      if (sensitive.some(value => text.includes(value))) throw new PullError('Remote response contained credential material and was discarded.');
      let json;
      try { json = JSON.parse(text); } catch { throw new PullError('Remote returned invalid JSON. Last good local copy kept.'); }
      if (containsSensitive(json)) throw new PullError('Remote response contained credential material and was discarded.');
      if (json.errors?.length) {
        if (json.errors.some(error => error.extensions?.code === 'CURSOR_EXPIRED' || /cursor.*expir/i.test(error.message ?? ''))) throw new PullError('Remote cursor expired; restarting the staged copy.', 'CURSOR_EXPIRED');
        throw new PullError('Remote query failed. No remote error text was recorded; last good local copy kept.');
      }
      return json;
    }
  }
  return Object.freeze({
    graphql: (query, variables = {}) => request('POST', '/content/v2', {query, variables}),
    types: source => request('GET', '/api/content/v3/types?id=' + encodeURIComponent(source)),
  });
}
