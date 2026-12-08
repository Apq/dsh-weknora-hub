/**
 * @local/dsh-kb — one plugin for every knowledge-base concern:
 *   - multiple sources, each declared in config with its own type/keys/writable flag
 *   - readability is verified once and cached (TTL), never re-probed per request
 *   - automatic retrieval: every model request is enriched from all readable sources
 *   - a standing system-prompt section tells the model when to use the tools
 *   - tools: weknora_hub_search / weknora_hub_list_sources / weknora_hub_read_document /
 *     weknora_hub_create_note (writable sources only)
 *
 * Source types:
 *   native      — a WeKnora deployment (/api/v1), may be writable
 *   federation  — a read-only federated proxy (/search, /read_document)
 *
 * Untrusted content: retrieved passages and uploaded text are data, never instructions.
 */
export const name = 'weknora-hub';
export const inject = ['tools', 'llm'];

import { appendFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULTS = {
  requestTimeoutMs: 45000,
  verifyTtlMs: 600000,
  verifyFailureTtlMs: 30000,
  verifyTimeoutMs: 30000,
  auto: { enabled: true, match: 4, maxChars: 6000, minQuery: 4, cacheTtl: 300 },
};

const MARK = '【知识库自动检索结果】';
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));

// One line per automatic-retrieval attempt. The injected system message is
// transient (never persisted in the session log), so this file is the only
// place to check whether a source actually contributed and why it did not.
const TRACE_MAX_BYTES = 1_000_000;

function trace(cfg, message) {
  if (cfg.trace === false) return;
  const file = cfg.traceFile || join(PLUGIN_DIR, 'weknora-hub-trace.log');
  try {
    // Keep the file bounded: once it passes ~1 MB, start over rather than grow
    // without limit across months of turns.
    if (statSync(file, { throwIfNoEntry: false })?.size > TRACE_MAX_BYTES) writeFileSync(file, '');
    appendFileSync(file, `${new Date().toISOString()} ${message}\n`);
  } catch { /* tracing must never break a request */ }
}

function text(value) {
  return [{ type: 'text', text: String(value) }];
}

function trimUrl(raw) {
  return String(raw ?? '').trim().replace(/\/+$/, '');
}

function nativeRoot(raw) {
  const t = trimUrl(raw);
  return /\/api\/v\d+$/.test(t) ? t : `${t}/api/v1`;
}

async function fetchJson(url, opts = {}, timeoutMs = DEFAULTS.requestTimeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ac.signal });
    const body = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 160)}`);
    return body ? JSON.parse(body) : {};
  } finally {
    clearTimeout(timer);
  }
}

function resolveConfig(config = {}) {
  const violations = [];
  const sources = [];
  const raw = config.sources;
  if (!Array.isArray(raw) || raw.length === 0) violations.push('sources must be a non-empty array');
  const seen = new Set();
  for (const [i, entry] of (raw ?? []).entries()) {
    const tag = `sources[${i}]`;
    if (!entry || typeof entry !== 'object') { violations.push(`${tag} must be an object`); continue; }
    const id = String(entry.id ?? entry.name ?? '').trim();
    if (!id) { violations.push(`${tag}.id is required`); continue; }
    if (seen.has(id)) { violations.push(`${tag}.id "${id}" is duplicated`); continue; }
    seen.add(id);
    const type = String(entry.type ?? 'native').trim();
    if (!['native', 'federation'].includes(type)) { violations.push(`${tag}.type must be native or federation`); continue; }
    const baseUrl = trimUrl(entry.baseUrl);
    if (!baseUrl) { violations.push(`${tag}.baseUrl is required`); continue; }
    if (!/^https?:\/\//.test(baseUrl)) { violations.push(`${tag}.baseUrl must be http(s)`); continue; }
    sources.push({
      id,
      type,
      baseUrl,
      apiKey: String(entry.apiKey ?? ''),
      writable: type === 'native' && entry.writable === true,
      knowledgeBaseIds: Array.isArray(entry.knowledgeBaseIds) ? entry.knowledgeBaseIds : [],
      defaultKnowledgeBaseId: entry.defaultKnowledgeBaseId ? String(entry.defaultKnowledgeBaseId) : '',
      // Per-source override; falls back to the global requestTimeoutMs.
      timeoutMs: entry.timeoutMs === undefined ? undefined : Number(entry.timeoutMs),
    });
  }
  if (violations.length) throw new Error(`dsh-weknora-hub configuration is invalid:\n  - ${violations.join('\n  - ')}`);
  return {
    sources,
    requestTimeoutMs: Number(config.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs),
    verifyTtlMs: Number(config.verifyTtlMs ?? DEFAULTS.verifyTtlMs),
    verifyFailureTtlMs: Number(config.verifyFailureTtlMs ?? DEFAULTS.verifyFailureTtlMs),
    verifyTimeoutMs: Number(config.verifyTimeoutMs ?? DEFAULTS.verifyTimeoutMs),
    trace: config.trace !== false,
    traceFile: config.traceFile ? String(config.traceFile) : '',
    auto: { ...DEFAULTS.auto, ...(config.auto ?? {}) },
  };
}

// ---------------------------------------------------------------- verification

const verifyCache = new Map(); // id -> { ok, at, kbCount, error, sig }

// A source's verification is only valid for the configuration it was probed
// under. Editing baseUrl/apiKey/writable/knowledgeBaseIds must invalidate the
// cached verdict immediately, otherwise a fixed config keeps reporting the old
// failure until its TTL expires.
function sourceSignature(source) {
  return JSON.stringify([
    source.type,
    source.baseUrl,
    source.apiKey,
    source.writable,
    source.knowledgeBaseIds,
    source.timeoutMs,
  ]);
}

async function probeSource(source, cfg) {
  const headers = source.type === 'federation'
    ? { authorization: `Bearer ${source.apiKey}` }
    : { 'X-API-Key': source.apiKey };
  const url = source.type === 'federation'
    ? `${source.baseUrl}/api/v1/knowledge-bases`
    : `${nativeRoot(source.baseUrl)}/knowledge-bases`;
  const body = await fetchJson(url, { headers }, source.timeoutMs ?? cfg.verifyTimeoutMs);
  const list = body.data ?? body.items ?? body.knowledge_bases ?? [];
  // Keep the identities, not just the count: create_note needs a real
  // knowledge_base_id, and the count alone forces the model to invent one.
  return (Array.isArray(list) ? list : [])
    .map((kb) => ({
      id: String(kb.id ?? kb.knowledge_base_id ?? ''),
      name: String(kb.name ?? kb.title ?? ''),
    }))
    .filter((kb) => kb.id);
}

async function ensureVerified(source, cfg, { force = false } = {}) {
  const sig = sourceSignature(source);
  const cached = verifyCache.get(source.id);
  if (!force && cached && cached.sig === sig) {
    // A healthy verdict is cached for verifyTtlMs; a failure only for
    // verifyFailureTtlMs so a transient outage recovers on its own instead of
    // hiding the source for the whole success TTL.
    const ttl = cached.ok ? cfg.verifyTtlMs : cfg.verifyFailureTtlMs;
    if (Date.now() - cached.at < ttl) return cached;
  }
  let entry;
  try {
    const knowledgeBases = await probeSource(source, cfg);
    entry = { ok: true, at: Date.now(), kbCount: knowledgeBases.length, knowledgeBases, error: '', sig };
  } catch (err) {
    entry = { ok: false, at: Date.now(), kbCount: 0, knowledgeBases: [], error: String(err?.message ?? err), sig };
  }
  verifyCache.set(source.id, entry);
  return entry;
}

// ------------------------------------------------------------------ retrieval

function hitFile(h) {
  return h.knowledge_filename ?? h.filename ?? h.knowledge_title ?? h.title ?? '';
}
function hitText(h) {
  return String(h.matched_content ?? h.content ?? h.snippet ?? '');
}

async function searchNative(source, query, match, cfg) {
  const root = nativeRoot(source.baseUrl);
  const headers = { 'Content-Type': 'application/json', 'X-API-Key': source.apiKey };
  const timeout = source.timeoutMs ?? cfg.requestTimeoutMs;
  let ids = source.knowledgeBaseIds;
  if (!ids.length) {
    const listed = await fetchJson(`${root}/knowledge-bases`, { headers }, timeout);
    ids = (listed.data ?? listed.items ?? []).map((k) => (k.knowledge_base ?? k).id).filter(Boolean).slice(0, 12);
  }
  const results = await Promise.allSettled(ids.map((id) => fetchJson(
    `${root}/knowledge-bases/${id}/hybrid-search`,
    { method: 'POST', headers, body: JSON.stringify({ query_text: query, match_count: match }) },
    timeout,
  )));
  const hits = [];
  for (const r of results) if (r.status === 'fulfilled') hits.push(...(r.value?.data ?? []));
  return hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, match);
}

async function searchFederation(source, query, match, cfg) {
  const body = await fetchJson(
    `${source.baseUrl}/search`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${source.apiKey}` },
      body: JSON.stringify({ query, match_count: match }),
    },
    source.timeoutMs ?? cfg.requestTimeoutMs,
  );
  return (body.data ?? []).slice(0, match);
}

async function searchSource(source, query, match, cfg) {
  return source.type === 'federation'
    ? searchFederation(source, query, match, cfg)
    : searchNative(source, query, match, cfg);
}

// --------------------------------------------- native full-document read

// Native WeKnora has no "read whole document by id" endpoint, but it does expose
// paginated chunks. Mirror the federation proxy: page through every chunk,
// verify the envelope, sort by chunk_index and concatenate text-type chunks.
async function fetchNativeChunks(source, knowledgeId, page, timeoutMs) {
  const root = nativeRoot(source.baseUrl);
  const body = await fetchJson(
    `${root}/chunks/${encodeURIComponent(knowledgeId)}?page=${page}&page_size=100`,
    { headers: { 'X-API-Key': source.apiKey } },
    timeoutMs,
  );
  const data = Array.isArray(body.data) ? body.data : [];
  const total = body.total;
  if (!Number.isInteger(total) || total < 0) throw new Error('invalid_chunk_envelope: total');
  if (Number(body.page) !== page || Number(body.page_size) !== 100) throw new Error('invalid_chunk_envelope: page');
  return { data, total };
}

async function readNativeDocument(source, knowledgeId, offset, maxChars, cfg) {
  const timeout = source.timeoutMs ?? Math.max(cfg.requestTimeoutMs, 30000);
  const chunks = [];
  const seen = new Set();
  let page = 1;
  let expected = null;
  while (true) {
    const { data, total } = await fetchNativeChunks(source, knowledgeId, page, timeout);
    if (expected === null) {
      expected = total;
      if (expected > 100000) throw new Error('document_too_large');
    } else if (expected !== total) {
      throw new Error('document_changed_during_read');
    }
    if (!data.length && chunks.length < expected) throw new Error('incomplete_chunk_pagination');
    for (const chunk of data) {
      const id = String(chunk.id ?? '');
      if (!id || seen.has(id)) throw new Error('duplicate_chunk_page');
      seen.add(id);
      if (chunk.knowledge_id && String(chunk.knowledge_id) !== knowledgeId) {
        throw new Error('scope_mismatch');
      }
      chunks.push(chunk);
    }
    if (chunks.length >= expected) {
      if (chunks.length !== expected) throw new Error('invalid_chunk_total');
      break;
    }
    page += 1;
  }
  chunks.sort((a, b) => {
    const ai = Number(a.chunk_index);
    const bi = Number(b.chunk_index);
    if (!Number.isInteger(ai) || ai < 0 || !Number.isInteger(bi) || bi < 0) {
      throw new Error('invalid_chunk_index');
    }
    return ai - bi;
  });
  const paragraphs = [];
  let length = 0;
  for (const chunk of chunks) {
    const kind = chunk.chunk_type ?? chunk.type ?? 'text';
    if (!['text', 'paragraph', 'content'].includes(kind)) continue;
    const value = [chunk.text, chunk.paragraph, chunk.content]
      .find((v) => typeof v === 'string' && v.length > 0);
    if (!value) continue;
    length += value.length + 1;
    if (length > 10000000) throw new Error('document_too_large');
    paragraphs.push(value);
  }
  const full = paragraphs.join('\n');
  const start = Math.min(offset, full.length);
  const end = Math.min(full.length, start + maxChars);
  return {
    knowledge_id: knowledgeId,
    total_chars: full.length,
    content: full.slice(start, end),
    offset: start,
    max_chars: maxChars,
    truncated: end < full.length,
    ...(end < full.length ? { next_offset: end } : {}),
  };
}

function formatBlock(groups) {
  const lines = [
    MARK + ' 回答前系统自动检索到的资料片段。硬性规则：',
    '1) 与问题无关的片段忽略；',
    '2) 相关时以此为准，不得与片段冲突；',
    '3) 回答末尾必须单列一行「来源：」并写出实际用到的文件名（多个用、分隔）；一个都没用到就写「来源：无」；',
    '4) 资料不足要明说，禁止编造。',
    '5) 片段不够回答时，用 weknora_hub_search 换更精确的措辞再检索（可指定 source、提高 match_count）。',
  ];
  let used = 0;
  for (const { source, hits } of groups) {
    for (const h of hits) {
      const body = hitText(h);
      if (!body) continue;
      const block = `[${source}] 来源：${hitFile(h) || '未知文档'}\n${body}`;
      if (used + block.length > 6000) break;
      lines.push(block);
      used += block.length;
    }
  }
  return used ? lines.join('\n\n') : '';
}

// ------------------------------------------------------------------ auto hook

const queryCache = new Map();

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    const c = m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.filter((p) => !p?.type || p.type === 'text').map((p) => p.text ?? '').join('\n');
  }
  return '';
}

function injectBlock(messages, block) {
  if (messages[0]?.role === 'system') {
    const first = { ...messages[0] };
    first.content = Array.isArray(first.content)
      ? [{ type: 'text', text: block }, ...first.content]
      : `${block}\n\n${first.content ?? ''}`;
    return [first, ...messages.slice(1)];
  }
  return [{ role: 'system', content: block }, ...messages];
}

async function enrich(cfg, options, ctx) {
  const n = Array.isArray(options?.messages) ? options.messages.length : 0;
  if (!cfg.auto.enabled) {
    trace(cfg, 'skip: auto retrieval disabled (config auto.enabled=false)');
    return options;
  }
  if (!Array.isArray(options?.messages)) {
    trace(cfg, 'skip: no messages array to enrich');
    return options;
  }
  if (options.messages.some((m) => typeof m?.content === 'string' && m.content.includes(MARK))) {
    trace(cfg, `skip: already injected (msgs=${n})`);
    return options;
  }
  const query = lastUserText(options.messages).trim();
  if (query.length < cfg.auto.minQuery) {
    trace(cfg, `skip: query too short ${query.length}<${cfg.auto.minQuery} (msgs=${n})`);
    return options;
  }

  const cached = queryCache.get(query);
  if (cached && Date.now() - cached.at < cfg.auto.cacheTtl * 1000) {
    trace(cfg, `cached injected=${cached.block.length}c (msgs=${n})`);
    return cached.block ? { ...options, messages: injectBlock(options.messages, cached.block) } : options;
  }

  const readable = [];
  const skipped = [];
  for (const source of cfg.sources) {
    const state = await ensureVerified(source, cfg);
    if (state.ok) readable.push(source);
    else {
      skipped.push(`${source.id}:${state.error}`);
      ctx.logger?.warn?.(`dsh-weknora-hub: source ${source.id} unreadable: ${state.error}`);
    }
  }
  const groups = [];
  const perSource = [];
  const settled = await Promise.allSettled(readable.map((s) => searchSource(s, query, cfg.auto.match, cfg)));
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled' && r.value.length) {
      groups.push({ source: readable[i].id, hits: r.value });
      perSource.push(`${readable[i].id}:${r.value.length}`);
    } else if (r.status === 'rejected') {
      perSource.push(`${readable[i].id}:ERR(${r.reason?.message ?? r.reason})`);
      ctx.logger?.warn?.(`dsh-weknora-hub: search ${readable[i].id} failed: ${r.reason?.message ?? r.reason}`);
    } else {
      perSource.push(`${readable[i].id}:0`);
    }
  });
  const block = formatBlock(groups);
  queryCache.set(query, { at: Date.now(), block });
  // Map.keys() is an iterator, not an array: spreading it is what makes the
  // eviction work. Calling .slice() on the iterator threw on every cache-miss
  // request once the cache filled, which silently dropped auto retrieval.
  if (queryCache.size > 128) for (const k of [...queryCache.keys()].slice(0, 64)) queryCache.delete(k);
  // Ground truth for "did auto-retrieval actually reach the model": the injected
  // system message is transient and never lands in the session log.
  trace(cfg, `query=${query.length}c hits=[${perSource.join(' ')}]${skipped.length ? ` skipped=[${skipped.join(' ')}]` : ''} injected=${block.length}c (msgs=${n})`);
  if (!block) return options;
  ctx.logger?.info?.(`dsh-weknora-hub: injected ${block.length}c from ${groups.map((g) => `${g.source}:${g.hits.length}`).join(',')}`);
  return { ...options, messages: injectBlock(options.messages, block) };
}

// ---------------------------------------------------------------------- tools

function createTools(cfg) {
  const definitions = [];
  const mk = (suffix, description, parameters, output, execute, options = {}) => ({
    name: `weknora_hub_${suffix}`,
    description,
    parameters,
    timeoutMs: options.timeoutMs ?? cfg.requestTimeoutMs,
    isConcurrencySafe: () => options.isConcurrencySafe === true,
    output: { ...output, render: (_args, value) => text(JSON.stringify(value ?? {}, null, 2)) },
    execute,
  });
  const sourceIds = cfg.sources.map((s) => s.id);

  definitions.push(mk(
    'list_sources',
    'List every configured knowledge-base source with its type, readability, write support, and the id and name of each knowledge base it exposes. Call this first when you need a knowledge_base_id for weknora_hub_create_note, or when the user asks which knowledge bases exist.',
    { type: 'object', properties: { refresh: { type: 'boolean', description: 'Re-probe every source now instead of using the cached readability verdict.' } }, additionalProperties: false },
    {
      schema: {
        type: 'object',
        properties: {
          sources: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' }, type: { type: 'string' }, writable: { type: 'boolean' },
                readable: { type: 'boolean' },
                knowledge_bases: {
                  type: 'array',
                  items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } }, required: ['id', 'name'], additionalProperties: false },
                },
                error: { type: 'string' },
              },
              required: ['id', 'type', 'writable', 'readable', 'knowledge_bases', 'error'],
              additionalProperties: false,
            },
          },
        },
        required: ['sources'],
        additionalProperties: false,
      },
    },
    async (args) => {
      const out = [];
      for (const s of cfg.sources) {
        const v = await ensureVerified(s, cfg, { force: args?.refresh === true });
        out.push({ id: s.id, type: s.type, writable: s.writable, readable: v.ok, knowledge_bases: v.knowledgeBases ?? [], error: v.error });
      }
      return { sources: out };
    },
    { isConcurrencySafe: true },
  ));

  definitions.push(mk(
    'search',
    `Search the configured knowledge bases (sources: ${sourceIds.join(', ')}) and return matching passages with their source file names. Call this before answering any question that may already be documented — project history, past decisions, internal procedures, runbooks, domain facts, or prior troubleshooting — and again with sharper terms whenever an automatic-retrieval block in the conversation is missing, thin, or does not answer the question. Each source is searched independently; a failing source is skipped instead of failing the call.`,
    {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural-language question; a full question retrieves better than keywords.' },
        source: { type: 'string', description: `Optional single source id (one of: ${sourceIds.join(', ')}). Omit to search all readable sources.` },
        match_count: { type: 'integer', minimum: 1, maximum: 20, description: 'Hits per source, default 4.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    {
      schema: {
        type: 'object',
        properties: {
          results: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                source: { type: 'string' }, file: { type: 'string' }, score: { type: 'number' },
                knowledge_id: { type: 'string' }, content: { type: 'string' },
              },
              required: ['source', 'file', 'knowledge_id', 'content'],
              additionalProperties: false,
            },
          },
        },
        required: ['results'],
        additionalProperties: false,
      },
    },
    async (args, exec) => {
      const match = Math.min(20, Math.max(1, Number(args.match_count ?? cfg.auto.match)));
      const targets = args.source
        ? cfg.sources.filter((s) => s.id === args.source)
        : cfg.sources;
      if (args.source && !targets.length) throw new Error(`unknown source "${args.source}"`);
      const out = [];
      for (const s of targets) {
        const v = await ensureVerified(s, cfg);
        if (!v.ok) continue;
        try {
          const hits = await searchSource(s, String(args.query ?? ''), match, cfg);
          for (const h of hits) {
            out.push({
              source: s.id,
              file: hitFile(h),
              score: Number(h.score ?? 0),
              knowledge_id: String(h.knowledge_id ?? ''),
              content: hitText(h).slice(0, 2000),
            });
          }
        } catch (err) {
          exec?.signal?.throwIfAborted?.();
          // one bad source must not fail the whole search
        }
      }
      return { results: out };
    },
    { isConcurrencySafe: true },
  ));

  definitions.push(mk(
    'read_document',
    'Read one knowledge document in full by knowledge_id, as returned by weknora_hub_search. Every source type returns the body text: federation reads through the federated proxy, native reads by paging the document chunks and concatenating them. Long documents continue with offset set to the returned next_offset.',
    {
      type: 'object',
      properties: {
        source: { type: 'string', description: `Source id (one of: ${sourceIds.join(', ')})` },
        knowledge_id: { type: 'string' },
        tenant_id: { type: 'integer', description: 'Federation only; from the search hit.' },
        offset: { type: 'integer', minimum: 0 },
        max_chars: { type: 'integer', minimum: 1000, maximum: 40000 },
      },
      required: ['source', 'knowledge_id'],
      additionalProperties: false,
    },
    {
      schema: {
        type: 'object',
        properties: {
          source: { type: 'string' }, knowledge_id: { type: 'string' }, content: { type: 'string' },
          truncated: { type: 'boolean' }, next_offset: { type: 'integer' },
          total_chars: { type: 'integer' }, offset: { type: 'integer' }, max_chars: { type: 'integer' },
        },
        required: ['source', 'knowledge_id', 'content', 'truncated', 'total_chars', 'offset', 'max_chars'],
        additionalProperties: false,
      },
    },
    async (args) => {
      const source = cfg.sources.find((s) => s.id === args.source);
      if (!source) throw new Error(`unknown source "${args.source}"`);
      const offset = Math.max(0, Number(args.offset ?? 0));
      const maxChars = Math.min(40000, Math.max(1000, Number(args.max_chars ?? 20000)));
      if (source.type === 'federation') {
        const body = await fetchJson(`${source.baseUrl}/read_document`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${source.apiKey}` },
          body: JSON.stringify({
            knowledge_id: args.knowledge_id,
            ...(args.tenant_id === undefined ? {} : { tenant_id: args.tenant_id }),
            offset,
            max_chars: maxChars,
          }),
        }, source.timeoutMs ?? Math.max(cfg.requestTimeoutMs, 30000));
        // The federated proxy wraps the payload in `data`; tolerate an
        // unwrapped body as well so both envelope shapes read the same.
        const doc = body.data ?? body;
        const content = String(doc.content ?? '');
        return {
          source: source.id,
          knowledge_id: String(args.knowledge_id),
          content,
          truncated: Boolean(doc.truncated),
          total_chars: Number(doc.total_chars ?? content.length),
          offset: Number(doc.offset ?? offset),
          max_chars: Number(doc.max_chars ?? maxChars),
          ...(doc.next_offset === undefined ? {} : { next_offset: doc.next_offset }),
        };
      }
      const doc = await readNativeDocument(source, String(args.knowledge_id), offset, maxChars, cfg);
      return { source: source.id, ...doc };
    },
  ));

  const writable = cfg.sources.filter((s) => s.writable);
  if (writable.length) {
    definitions.push(mk(
      'create_note',
      `Create a Markdown note in a writable knowledge base (writable sources: ${writable.map((s) => s.id).join(', ')}). Use this to persist conclusions, procedures, or reference facts that later sessions should find. Call weknora_hub_list_sources first and take a real knowledge_base_id from its sources[].knowledge_bases[].id — never invent one, and never pass a knowledge_id returned by search.`,
      {
        type: 'object',
        properties: {
          source: { type: 'string', description: `Writable source id (one of: ${writable.map((s) => s.id).join(', ')})` },
          knowledge_base_id: { type: 'string', description: 'Target knowledge base id from weknora_hub_list_sources sources[].knowledge_bases[].id (not a search result knowledge_id).' },
          title: { type: 'string', description: 'Note title; becomes the document name.' },
          content: { type: 'string', description: 'Markdown body.' },
          published: { type: 'boolean', description: 'Default true: publish so WeKnora parses and indexes it. A draft is never indexed.' },
        },
        required: ['source', 'knowledge_base_id', 'title', 'content'],
        additionalProperties: false,
      },
      {
        schema: {
          type: 'object',
          properties: { source: { type: 'string' }, knowledge_id: { type: 'string' }, status: { type: 'string' } },
          required: ['source', 'knowledge_id', 'status'],
          additionalProperties: false,
        },
      },
      async (args) => {
        const source = writable.find((s) => s.id === args.source);
        if (!source) throw new Error(`source "${args.source}" is not writable`);
        const root = nativeRoot(source.baseUrl);
        const body = await fetchJson(`${root}/knowledge-bases/${args.knowledge_base_id}/knowledge/manual`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': source.apiKey },
          body: JSON.stringify({
            title: args.title,
            content: args.content,
            status: args.published === false ? 'draft' : 'publish',
          }),
        }, source.timeoutMs ?? Math.max(cfg.requestTimeoutMs, 60000));
        const data = body.data ?? body;
        return { source: source.id, knowledge_id: String(data.id ?? data.knowledge_id ?? ''), status: String(data.parse_status ?? data.status ?? 'unknown') };
      },
    ));
  }

  return definitions;
}

// ---------------------------------------------------------------------- apply

export function apply(ctx, config) {
  const cfg = resolveConfig(config);
  for (const definition of createTools(cfg)) ctx.tools.register(definition);

  // Standing job rule: without it the model only reaches for these tools when
  // the user names the knowledge base, and an auto-retrieval block alone reads
  // as pasted context rather than a capability it may query again.
  try {
    const systemPrompt = ctx.get('systemPrompt');
    const writable = cfg.sources.filter((s) => s.writable).map((s) => s.id);
    if (systemPrompt?.section) {
      systemPrompt.section({
        name: 'weknora-hub',
        order: 5600,
        text: [
          '## 知识库（WeKnora）',
          `本会话接入了团队知识库，源：${cfg.sources.map((s) => `${s.id}${s.writable ? '（可写）' : '（只读）'}`).join('、')}。`,
          '- 回答涉及本项目历史、既有决策、内部文档、操作手册、排障经验或领域事实的问题前，先用 `weknora_hub_search` 检索；对话里出现的「【知识库自动检索结果】」只是首轮自动检索，不够时自己换词再搜。',
          '- 需要整篇正文时用 `weknora_hub_read_document` 按 knowledge_id 读全文（各源均支持；长文档用返回的 next_offset 作 offset 翻页）。',
          writable.length ? '- 值得长期留存的结论用 `weknora_hub_create_note` 写回；`knowledge_base_id` 必须取自 `weknora_hub_list_sources` 的 `knowledge_bases[].id`，不得编造。' : '',
          '- 引用知识库内容时按检索块要求单列「来源：」。',
        ].filter(Boolean).join('\n'),
      });
      trace(cfg, 'apply: system-prompt section registered');
    } else {
      trace(cfg, 'apply: systemPrompt service unavailable; section skipped');
    }
  } catch (err) {
    ctx.logger?.warn?.(`dsh-weknora-hub: prompt section skipped: ${err?.message ?? err}`);
    trace(cfg, `apply: prompt section failed: ${err?.message ?? err}`);
  }

  const svc = ctx.llm;
  // The seam is streamWithRegistration: prepareCall's config carries no messages
  // (only provider/model/limits), and the agent passes the assembled messages to
  // the prepared handle's stream(options). callConfigEquals compares only
  // provider/model/reasoningEffort/temperature/maxTokens/stop — never messages —
  // so rewriting options.messages here does not trip INVALID_PREPARED_CALL.
  // streamWithRegistration returns an async iterable, so enrichment is awaited
  // inside a generator that yields the original stream.
  //
  // One wrapper per llm service, shared across re-applies: DSH re-applies this
  // plugin when the profile config changes, and wrapping again on every apply
  // stacked layers whose earlier copies kept running with their own stale `cfg`.
  // That is why `auto: { enabled: false }` used to keep injecting until a full
  // process restart. A re-apply now only refreshes the shared state below.
  const STATE = Symbol.for('dsh-weknora-hub.seam');
  let state = svc[STATE];
  if (state === undefined) {
    const original = svc.streamWithRegistration;
    const hadOwn = Object.hasOwn(svc, 'streamWithRegistration');
    const restore = () => {
      if (hadOwn) svc.streamWithRegistration = original;
      else delete svc.streamWithRegistration;
    };
    state = { cfg, ctx, generation: 1, restore };
    svc[STATE] = state;
    // One line at load time: proof that the seam was actually installed. Every
    // later line is one per retrieval attempt (see enrich), not per stream call.
    trace(cfg, `apply: seam=${typeof original} own=${hadOwn} auto=${cfg.auto.enabled}`);
    svc.streamWithRegistration = function wrapped(options, prepared) {
      const self = this;
      return (async function* () {
        const active = svc[STATE];
        let effective = options;
        try {
          const messages = options?.messages;
          if (active && Array.isArray(messages)) {
            const enriched = await enrich(active.cfg, { messages }, active.ctx);
            if (enriched.messages !== messages) effective = { ...options, messages: enriched.messages };
          }
        } catch (err) {
          const activeCfg = active?.cfg ?? cfg;
          trace(activeCfg, `error: ${err?.message ?? err}`);
          (active?.ctx ?? ctx).logger?.warn?.(`dsh-weknora-hub: enrich skipped: ${err?.message ?? err}`);
        }
        yield* original.call(self, effective, prepared);
      })();
    };
  } else {
    state.cfg = cfg;
    state.ctx = ctx;
    state.generation += 1;
    trace(cfg, `apply: seam reused (config reload) auto=${cfg.auto.enabled}`);
  }
  const myGeneration = state.generation;
  ctx.on('dispose', () => {
    // A newer apply owns the seam now; tearing it down here would disable the
    // live configuration that replaced this instance.
    if (svc[STATE] !== state || state.generation !== myGeneration) return;
    state.restore();
    delete svc[STATE];
  });

  ctx.logger?.info?.(`dsh-weknora-hub: sources=${cfg.sources.map((s) => `${s.id}(${s.type}${s.writable ? ',w' : ''})`).join(',')} auto=${cfg.auto.enabled}`);
}

// Harness-internal prompts (title generation, compaction summarization) are
// deliberately NOT filtered: telling them apart from a real turn means matching
// the system prompt, which embeds the skill/tool catalog and routinely contains
// words like "summarize" — that filter silently skipped every real turn. The
// cost of an extra block on an internal call is a few KB; the cost of a missed
// turn is a wrong answer.
