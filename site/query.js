'use strict';
// SPARQL over the FDP with Comunica, entirely in the browser.
//
// #/query?q=<sparql>&s=fdp&s=<endpoint url>…
//
// Sources:
//   fdp            the metadata the viewer has already loaded: every Turtle file, one named graph per file,
//                  queried as a union default graph (use GRAPH ?file { … } to see which file says what).
//   <endpoint url> any SPARQL endpoint the catalogs describe (an am:sparql-endpoint distribution whose access
//                  service has a dcat:endpointURL). Several sources are federated by Comunica; a single
//                  endpoint gets the whole query pushed down to it.
//
// Comunica (vendor/comunica-browser.js, ~600 kB gzipped) is only loaded when this page is opened.
// Relies on app.js globals: store, rawBase, catalogs, allDistributions, locate, hrefFor, crumbs, esc, $, link, localName, shortTitle.

const COMUNICA_SRC = 'vendor/comunica-browser.js';
const MAX_ROWS_SHOWN = 2000;
let comunicaEngine = null;
let comunicaLoading = null;
let runningStream = null;

const Q_PREFIXES = `PREFIX dcat: <http://www.w3.org/ns/dcat#>
PREFIX dcterms: <http://purl.org/dc/terms/>
PREFIX prov: <http://www.w3.org/ns/prov#>
PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
`;

const Q_EXAMPLES = [
  { label: 'All SPARQL endpoints in this FDP', sources: ['fdp'], q: Q_PREFIXES + `
SELECT ?catalogTitle ?distributionTitle ?endpoint WHERE {
  ?catalog a dcat:Catalog ; dcterms:title ?catalogTitle ; dcat:dataset/dcat:distribution ?d .
  ?d dcterms:type ?type ; dcterms:title ?distributionTitle ; dcat:accessService/dcat:endpointURL ?endpoint .
  ?type skos:prefLabel "SPARQL endpoint"@en .
}
ORDER BY ?catalogTitle ?distributionTitle` },
  { label: 'Ways to get data, counted per access method', sources: ['fdp'], q: Q_PREFIXES + `
SELECT ?method (COUNT(DISTINCT ?d) AS ?distributions) WHERE {
  ?d a dcat:Distribution ; dcterms:type ?type .
  ?type skos:prefLabel ?method .
}
GROUP BY ?method
ORDER BY DESC(?distributions)` },
  { label: 'Copies and conversions (prov:wasDerivedFrom)', sources: ['fdp'], q: Q_PREFIXES + `
SELECT ?copy ?copyTitle ?original WHERE {
  ?copy prov:wasDerivedFrom ?original ; dcterms:title ?copyTitle .
}
ORDER BY ?copyTitle` },
  { label: 'Datasets with version and dates', sources: ['fdp'], q: Q_PREFIXES + `
SELECT ?catalogTitle ?datasetTitle ?version ?issued ?modified WHERE {
  ?catalog a dcat:Catalog ; dcterms:title ?catalogTitle ; dcat:dataset ?ds .
  ?ds dcterms:title ?datasetTitle .
  OPTIONAL { ?ds dcat:version ?version }
  OPTIONAL { ?ds dcterms:issued ?issued }
  OPTIONAL { ?ds dcterms:modified ?modified }
}
ORDER BY ?catalogTitle ?datasetTitle` },
  { label: 'Which Turtle file describes how many distributions', sources: ['fdp'], q: Q_PREFIXES + `
SELECT ?file (COUNT(DISTINCT ?d) AS ?distributions) WHERE {
  GRAPH ?file { ?d a dcat:Distribution }
}
GROUP BY ?file
ORDER BY DESC(?distributions)` },
  { label: 'GBIF on QLever: a few taxa from the backbone', sources: ['https://qlever.dev/api/gbif'], q: `PREFIX dwc: <http://rs.tdwg.org/dwc/terms/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
SELECT ?taxon ?name WHERE {
  ?taxon a dwc:Taxon ; rdfs:label ?name .
}
LIMIT 20` },
  // Runs on the BHL endpoint, which calls the others: counting pages there is fast, shipping them out is not.
  { label: 'Plants of Suriname: chemistry (ENPKG), records (GBIF) and literature (BHL), linked by Wikidata',
    sources: ['https://koetai.semscape.org/u/0000-0001-9773-4008/bhl/sparql'], q: `PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX enpkg: <https://enpkg.commons-lab.org/kg/>
PREFIX dwc: <http://rs.tdwg.org/dwc/terms/>
PREFIX dwciri: <http://rs.tdwg.org/dwc/iri/>

SELECT ?taxon ?name ?gbif_records ?enpkg_samples ?known_compounds
       (COUNT(DISTINCT ?page) AS ?bhl_pages) WHERE {
  SERVICE <https://qlever.dev/api/wikidata> {
    SELECT ?taxon ?name ?gbif_records ?enpkg_samples ?known_compounds WHERE {
      { SELECT ?taxon ?name ?gbif_records ?enpkg_samples WHERE {
          # 1. ENPKG: plants whose chemistry was measured
          SERVICE <https://enpkg.commons-lab.org/graphdb/repositories/ENPKG> {
            SELECT ?taxon (COUNT(DISTINCT ?m) AS ?enpkg_samples) WHERE {
              ?m a enpkg:RawMaterial ; enpkg:has_wd_id ?taxon
            } GROUP BY ?taxon }
          # 2. Wikidata: from the ENPKG plant to its GBIF number
          ?taxon wdt:P225 ?name ; wdt:P846 ?gbifId .
          BIND(IRI(CONCAT("https://www.gbif.org/species/", ?gbifId)) AS ?gbif)
          # 3. GBIF: plant records from Suriname
          SERVICE <https://qlever.dev/api/gbif> {
            SELECT ?gbif (COUNT(?o) AS ?gbif_records) WHERE {
              ?o dwc:countryCode "SR" ; dwciri:toTaxon ?gbif .
              ?gbif dwc:kingdom "Plantae"
            } GROUP BY ?gbif }
        } ORDER BY DESC(?gbif_records) LIMIT 25 }
      # Wikidata: compounds reported from the plant
      OPTIONAL { SELECT ?taxon (COUNT(DISTINCT ?c) AS ?known_compounds) WHERE {
          ?c wdt:P703 ?taxon } GROUP BY ?taxon }
    } }
  # 4. BHL: pages that mention the plant, matched by name
  OPTIONAL { ?page dwc:scientificName ?name }
} GROUP BY ?taxon ?name ?gbif_records ?enpkg_samples ?known_compounds
ORDER BY DESC(?gbif_records)` },
  { label: 'FLAIR-GG: classes used in every germplasm bank (federated)', sources: 'flair-germplasm', q: `SELECT DISTINCT ?class WHERE {
  ?s a ?class .
}
LIMIT 50` },
];

// SPARQL endpoints described in the catalogs, one entry per endpoint URL.
function sparqlSources() {
  const seen = new Map();
  for (const { c, ds, d } of allDistributions()) {
    if (localName(d.type) !== 'sparql-endpoint') continue;
    const url = (d.services.find(s => s.endpointURL) || {}).endpointURL || d.accessURL;
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.set(url, { url, catalog: shortTitle(c.title), catalogKey: c.key, title: d.title || d.id, dataset: ds });
  }
  return [...seen.values()];
}

function exampleSources(ex, all) {
  if (ex.sources === 'flair-germplasm') return all.filter(s => /^flair-gg/.test(s.catalogKey) && /\/germplasm$/.test(s.url)).map(s => s.url);
  return ex.sources;
}

// The viewer's store, minus the copy of the index it keeps under its same-origin URL (app.js re-keys
// the index under its canonical IRI and keeps both), so a union default graph has no duplicate triples.
let fdpStore = null;
function getFdpStore() {
  if (fdpStore && fdpStore.sourceSize === store.size) return fdpStore;
  const s = new N3.Store();
  for (const g of store.getGraphs(null, null, null))
    if (!(rawBase && g.value.startsWith(location.origin + '/'))) s.addQuads(store.getQuads(null, null, null, g));
  s.sourceSize = store.size;
  return (fdpStore = s);
}

function loadComunica() {
  if (comunicaEngine) return Promise.resolve(comunicaEngine);
  if (!comunicaLoading) comunicaLoading = new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = COMUNICA_SRC;
    el.onload = () => { comunicaEngine = new window.Comunica.QueryEngine(); resolve(comunicaEngine); };
    el.onerror = () => { comunicaLoading = null; reject(new Error(`Could not load ${COMUNICA_SRC}`)); };
    document.head.appendChild(el);
  });
  return comunicaLoading;
}

function showQuery(params) {
  const endpoints = sparqlSources();
  const q = params.get('q') || Q_EXAMPLES[0].q;
  const chosen = new Set(params.getAll('s').length ? params.getAll('s') : ['fdp']);
  const known = new Set(['fdp', ...endpoints.map(s => s.url)]);
  const extra = [...chosen].filter(s => !known.has(s));
  const byCatalog = endpoints.reduce((m, s) => (m[s.catalog] = m[s.catalog] || []).push(s) && m, {});
  const fdp = getFdpStore();
  const files = fdp.getGraphs(null, null, null).length;

  $('view').innerHTML = '<div class="wrap">' + crumbs([{ label: 'SPARQL' }]) + `<div class="page-head"><div class="eyebrow">SPARQL</div>
    <h1>Query this FDP</h1>
    <p>Ask SPARQL questions about the FDP itself, about the endpoints it lists, or both at once. Everything runs in your
      browser with <a href="https://comunica.dev/" target="_blank" rel="noopener">Comunica</a>: the metadata is the Turtle
      this page has already loaded, and the endpoints come straight from the catalogs. Pick several sources to federate them.</p>
  </div>
  <section class="q-section">
    <div class="q-toolbar">
      <select id="q-example" aria-label="Example queries"><option value="">Examples…</option>
        ${Q_EXAMPLES.map((x, i) => `<option value="${i}">${esc(x.label)}</option>`).join('')}</select>
    </div>
    <textarea id="q-text" class="q-text mono" spellcheck="false" aria-label="SPARQL query">${esc(q)}</textarea>
    <fieldset class="q-sources"><legend>Sources</legend>
      <label class="q-src"><input type="checkbox" value="fdp"${chosen.has('fdp') ? ' checked' : ''}>
        <span><strong>This FDP's metadata</strong> <span class="q-sub">${files} Turtle files · ${fdp.size.toLocaleString()} triples · in memory</span></span></label>
      <details${[...chosen].some(s => s !== 'fdp') ? ' open' : ''}><summary>SPARQL endpoints from the catalogs (${endpoints.length})</summary>
        ${Object.entries(byCatalog).map(([cat, list]) => `<div class="q-group"><div class="q-group-title">${esc(cat)}</div>
          ${list.map(s => `<label class="q-src"><input type="checkbox" value="${esc(s.url)}"${chosen.has(s.url) ? ' checked' : ''}>
            <span>${esc(s.title)} <span class="q-sub mono">${esc(s.url)}</span></span></label>`).join('')}</div>`).join('')}
      </details>
      <label class="q-extra">Other SPARQL endpoints <span class="q-sub">one URL per line, e.g. https://query.wikidata.org/sparql</span>
        <textarea id="q-extra" class="mono" rows="2" spellcheck="false">${esc(extra.join('\n'))}</textarea></label>
    </fieldset>
    <div class="q-actions">
      <button class="btn" id="q-run">Run query</button>
      <button class="btn ghost" id="q-stop" hidden>Stop</button>
      <button class="btn ghost" id="q-link">Copy link</button>
      <span class="q-status" id="q-status"></span>
    </div>
    <p class="q-hint">Endpoints are queried from your browser, so they must allow cross-origin requests (CORS).
      Federated queries fetch matching triples from every source and join them here: keep patterns selective and add a LIMIT.</p>
    <div id="q-results"></div>
  </section></div>`;

  $('q-example').onchange = e => {
    const ex = Q_EXAMPLES[+e.target.value];
    if (!ex) return;
    $('q-text').value = ex.q;
    const want = new Set(exampleSources(ex, endpoints));
    document.querySelectorAll('.q-sources input').forEach(i => { i.checked = want.has(i.value); });
    $('q-extra').value = '';
    if ([...want].some(s => s !== 'fdp')) document.querySelector('.q-sources details').open = true;
    e.target.value = '';
  };
  $('q-run').onclick = runQuery;
  $('q-extra').oninput = () => { if ($('q-extra').value.trim()) document.querySelector('.q-sources details').open = true; };
  $('q-stop').onclick = stopQuery;
  $('q-link').onclick = () => {
    updateQueryHash();
    const ok = () => setStatus('Link copied.'), fail = () => setStatus('The link to this query is in the address bar.');
    if (navigator.clipboard) navigator.clipboard.writeText(location.href).then(ok, fail); else fail();
  };
  $('q-text').onkeydown = e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runQuery(); } };
  if (params.get('run') === '1') runQuery();
}

const selectedSources = () => [...new Set([
  ...[...document.querySelectorAll('.q-sources input:checked')].map(i => i.value),
  ...($('q-extra') ? $('q-extra').value.split(/\s+/).filter(u => /^https?:\/\//i.test(u)) : []),
])];
const setStatus = (msg, cls) => { const el = $('q-status'); if (el) { el.textContent = msg; el.className = 'q-status' + (cls ? ' ' + cls : ''); } };

function updateQueryHash() {
  const p = new URLSearchParams();
  p.set('q', $('q-text').value);
  selectedSources().forEach(s => p.append('s', s));
  history.replaceState(null, '', '#/query?' + p.toString());
}

function stopQuery() {
  if (runningStream) { runningStream.destroy(); runningStream = null; }
  $('q-run').disabled = false; $('q-stop').hidden = true;
}

// Some endpoints (Koetai nodes) label SPARQL JSON results plain application/json, which Comunica refuses.
async function fetchSparql(input, init) {
  const res = await fetch(input, init);
  if (!res.ok || !/^application\/json\b/i.test(res.headers.get('content-type') || '')) return res;
  const headers = new Headers(res.headers);
  headers.set('content-type', 'application/sparql-results+json');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

async function runQuery() {
  stopQuery();
  const text = $('q-text').value;
  const chosen = selectedSources();
  if (!chosen.length) { $('q-results').innerHTML = ''; setStatus('Pick at least one source.', 'error'); return; }
  updateQueryHash();
  $('q-results').innerHTML = '';
  $('q-run').disabled = true;
  setStatus(comunicaEngine ? 'Running…' : 'Loading Comunica…');
  const t0 = performance.now();
  try {
    const engine = await loadComunica();
    setStatus('Running…');
    const sources = chosen.map(s => s === 'fdp' ? getFdpStore() : { type: 'sparql', value: s });
    const context = { sources, lenient: false, fetch: fetchSparql };
    if (chosen.includes('fdp')) context.unionDefaultGraph = true;
    const result = await engine.query(text, context);
    if (result.resultType === 'boolean') {
      const v = await result.execute();
      $('q-results').innerHTML = `<div class="notice">ASK → <strong>${v}</strong></div>`;
      finish(t0, null);
    } else if (result.resultType === 'bindings') {
      const vars = (await result.metadata()).variables.map(v => (v.variable || v).value);
      streamTable(await result.execute(), vars, b => vars.map(v => b.get(v)), t0);
    } else if (result.resultType === 'quads') {
      streamTable(await result.execute(), ['subject', 'predicate', 'object', 'graph'],
        q => [q.subject, q.predicate, q.object, q.graph.termType === 'DefaultGraph' ? null : q.graph], t0);
    } else {
      $('q-results').innerHTML = '<div class="notice">Update queries are not supported here.</div>';
      finish(t0, null);
    }
  } catch (e) {
    stopQuery();
    setStatus('', '');
    $('q-results').innerHTML = `<div class="notice error">${esc(e.message)}${/fetch|network|CORS/i.test(e.message)
      ? '<br>An endpoint may be down or may not allow cross-origin requests from a browser.' : ''}</div>`;
  }
}

function streamTable(stream, header, cells, t0) {
  runningStream = stream;
  $('q-stop').hidden = false;
  $('q-results').innerHTML = `<div class="q-scroll"><table class="q-table"><thead><tr>${header.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody id="q-body"></tbody></table></div>`;
  const body = $('q-body');
  let n = 0, buffer = [];
  const flush = () => { if (buffer.length) { body.insertAdjacentHTML('beforeend', buffer.join('')); buffer = []; } };
  const timer = setInterval(() => { flush(); setStatus(`Running… ${n.toLocaleString()} results`); }, 200);
  stream.on('data', item => {
    n++;
    if (n <= MAX_ROWS_SHOWN) buffer.push(`<tr>${cells(item).map(t => `<td>${termHtml(t)}</td>`).join('')}</tr>`);
  });
  const done = err => {
    clearInterval(timer); flush();
    if (runningStream === stream) runningStream = null;
    $('q-run').disabled = false; $('q-stop').hidden = true;
    if (err) { $('q-results').insertAdjacentHTML('beforeend', `<div class="notice error">${esc(err.message)}</div>`); setStatus(''); return; }
    finish(t0, n);
  };
  stream.on('end', () => done());
  stream.on('error', done);
  stream.on('close', () => { if (runningStream === stream) done(); });
}

function finish(t0, n) {
  $('q-run').disabled = false; $('q-stop').hidden = true;
  const s = ((performance.now() - t0) / 1000).toFixed(2);
  setStatus(n == null ? `Done in ${s} s` : `${n.toLocaleString()} result${n !== 1 ? 's' : ''} in ${s} s` +
    (n > MAX_ROWS_SHOWN ? ` (first ${MAX_ROWS_SHOWN.toLocaleString()} shown)` : ''));
}

// IRIs that the viewer knows open its own page; other IRIs open as links; literals show language or datatype.
function termHtml(t) {
  if (!t) return '';
  if (t.termType === 'NamedNode') {
    const hit = locate(t.value);
    const cat = hit ? null : catalogs.find(c => c.iri === t.value || c.ref === t.value);
    const internal = hit ? hrefFor(hit.c.key, hit.ds.id) : (cat ? hrefFor(cat.key) : null);
    const text = esc(t.value);
    return internal ? `<a href="${internal}" title="Open in this FDP">${text}</a>`
      : (/^https?:\/\//i.test(t.value) ? `<a href="${text}" target="_blank" rel="noopener">${text}</a>` : `<span class="mono">${text}</span>`);
  }
  if (t.termType === 'Literal') {
    const dt = t.datatype && t.datatype.value;
    const tag = t.language ? `@${t.language}` : (dt && !dt.endsWith('#string') && !dt.endsWith('#langString') ? localName(dt) : '');
    return `${esc(t.value)}${tag ? ` <span class="q-sub">${esc(tag)}</span>` : ''}`;
  }
  return `<span class="q-sub mono">_:${esc(t.value)}</span>`;
}
