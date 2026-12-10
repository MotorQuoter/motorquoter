// batch 263 — in-memory Supabase + Stripe for executing the assess GET handler under a validator (no DB, no network).
// The test sets globalThis.__routeStub = { row, stripeSession, refunds } before each call; every DB write is recorded in
// globalThis.__routeStub.writes. Filters are applied to the one row, so a claim filtered on status really can miss.
// Loaded twice (?m=supabase / ?m=stripe) — both copies read the same globalThis state. Dev tooling only.

function S() { return globalThis.__routeStub; }

function getPath(obj, path) {
  // "vehicle_details->_settling->>token" → obj.vehicle_details._settling.token
  return path.split(/->>?/).reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

class Query {
  constructor(table) { this.table = table; this.op = 'select'; this.filters = []; this.patch = null; this.cols = '*'; this.isSingle = false; }
  select(cols = '*') { if (!['update', 'insert', 'upsert'].includes(this.op)) this.op = 'select';   /* batch 267: insert().select() stays an insert */ this.cols = cols; this.returning = true; return this; }
  update(patch) { this.op = 'update'; this.patch = patch; return this; }
  insert(rows) { this.op = 'insert'; this.patch = rows; return this; }
  upsert(rows) { this.op = 'upsert'; this.patch = rows; return this; }
  eq(col, v) { this.filters.push(['eq', col, v]); return this; }
  neq(col, v) { this.filters.push(['neq', col, v]); return this; }
  in(col, vs) { this.filters.push(['in', col, vs]); return this; }
  is(col, v) { this.filters.push(['is', col, v]); return this; }
  gte() { return this; }
  lt() { return this; }
  order() { return this; }
  limit() { return this; }
  single() { this.isSingle = true; return this; }
  maybeSingle() { this.isSingle = true; return this; }
  matches(row) {
    return this.filters.every(([op, col, v]) => {
      const cur = col.includes('->') ? getPath(row, col) : row[col];
      if (op === 'eq') return String(cur) === String(v);
      if (op === 'neq') return String(cur) !== String(v);
      if (op === 'in') return v.includes(cur);
      if (op === 'is') return v === null ? cur == null : cur === v;
      return true;
    });
  }
  run() {
    const st = S();
    if (this.table !== 'salvage_sessions') {
      st.writes.push({ table: this.table, op: this.op, patch: this.patch });
      return { data: this.isSingle ? null : [], error: null };
    }
    const row = st.row;
    if (this.op === 'select') {
      const hit = row && this.matches(row) ? structuredClone(row) : null;
      return this.isSingle ? { data: hit, error: hit ? null : { message: 'no row' } } : { data: hit ? [hit] : [], error: null };
    }
    if (this.op === 'update') {
      // batch 270: opt-in __routeStub.failUpdate(patch) → true makes THIS update fail (PostgREST-style error, nothing written)
      if (typeof st.failUpdate === 'function' && st.failUpdate(this.patch)) {
        st.writes.push({ table: this.table, op: 'update', patch: structuredClone(this.patch), filters: this.filters, matched: false, failed: true });
        return { data: null, error: { message: 'route-stubs: update failed (failUpdate)' } };
      }
      const hit = row && this.matches(row);
      st.writes.push({ table: this.table, op: 'update', patch: structuredClone(this.patch), filters: this.filters, matched: !!hit });
      if (hit) Object.assign(row, structuredClone(this.patch));
      return { data: hit ? [{ id: row.id }] : [], error: null };
    }
    st.writes.push({ table: this.table, op: this.op, patch: this.patch });
    // batch 267: an insert that asks for its row back gets an id (checkout / promo-checkout read session.id)
    if (this.op === 'insert' && this.isSingle) return { data: { id: 'stub-inserted-id' }, error: null };
    return { data: null, error: null };
  }
  then(res, rej) { try { res(this.run()); } catch (e) { rej(e); } }
}

export function createClient() {
  return {
    from: (table) => new Query(table),
    // batch 267: opt-in storage — globalThis.__routeStub.storage = Set of stored paths ('<folder>/<name>'). Unset → as batch 263
    // (download throws, list errors). Every call is recorded in __routeStub.storageCalls when that array is present.
    storage: { from: (bucket) => ({
      download: async (path) => {
        const st = S(); st.storageCalls?.push(['download', bucket, path]);
        if (!st.storage) throw new Error('route-stubs: storage not stubbed');
        // batch 270: opt-in __routeStub.storageBytes = Map(path → Buffer) serves real photo bytes (a cassette lot's images)
        const bytes = st.storageBytes?.get(path) ?? new Uint8Array([0xff, 0xd8, 0xff]);
        return st.storage.has(path) ? { data: new Blob([bytes]), error: null } : { data: null, error: { message: 'Object not found' } };
      },
      list: async (folder) => {
        const st = S(); st.storageCalls?.push(['list', bucket, folder]);
        if (st.storageListError) return { data: null, error: { message: st.storageListError } };
        if (!st.storage) return { data: null, error: { message: 'route-stubs: storage not stubbed' } };
        return { data: [...st.storage].filter((p) => p.startsWith(`${folder}/`)).map((p) => ({ name: p.slice(folder.length + 1) })), error: null };
      },
      createSignedUrl: async () => ({ data: null }),
    }) },
    rpc: async () => ({ data: null, error: null }),
  };
}

export default class Stripe {
  constructor() {
    this.checkout = { sessions: {
      retrieve: async (id) => { S().stripeCalls.push(['checkout.sessions.retrieve', id]); return S().stripeSession; },
      create: async (q) => { S().stripeCalls.push(['checkout.sessions.create', q]); return { url: 'https://stripe.test/checkout' }; },   // batch 267
    } };
    this.refunds = {
      list: async (q) => { S().stripeCalls.push(['refunds.list', q]); return { data: S().refunds || [] }; },
      // batch 267: __routeStub.refundCreate = 'ok' → a refund is created; anything else → throws (batch 263 default)
      create: async (q) => { S().stripeCalls.push(['refunds.create', q]); if (S().refundCreate === 'ok') return { id: 're_stub_1' }; throw new Error('route-stubs: a refund was attempted'); },
    };
  }
}
