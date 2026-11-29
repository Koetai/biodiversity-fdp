---
name: biodiversity-fdp
description: Find and query biodiversity data through Data Platter, the Koetai biodiversity FAIR Data Point (GBIF, iNaturalist, BHL, Plazi, UniProt, OpenStreetMap, GeoNames, FLAIR-GG), including SPARQL over its DCAT metadata and Comunica federation. Use for questions about species occurrences, taxonomy, biodiversity literature, germplasm, or where and how to get these data.
---

# Data Platter (biodiversity FAIR Data Point)

Data Platter (formerly Biodiversity FDP) at https://koetai.github.io/biodiversity-fdp/ is a lean FAIR Data Point: a DCAT index over
biodiversity infrastructures. **The catalog files are the source of truth** — read
them instead of relying on memory, because endpoints, snapshots, and counts change.

- Index: `https://raw.githubusercontent.com/Koetai/biodiversity-fdp/main/fdp/biodiversity-index/catalog.ttl`
- One sub-catalog per resource: `.../fdp/{name}-fdp/catalog.ttl`
  (`inaturalist`, `gbif`, `bhl`, `plazi`, `uniprot`, `openstreetmap`, `geonames`, `flair-gg`)
- Same files on `https://koetai.github.io/biodiversity-fdp/fdp/...` as a mirror.

## Model of the catalog

`dcat:Catalog` (one resource) → `dcat:Dataset` (a version or slice, with
`dcat:version`, `dcterms:issued`) → `dcat:Distribution` (one way to get it) →
optional `dcat:accessService` / `dcat:DataService` with `dcat:endpointURL`.

Every distribution has:
- `dcterms:type` from the access-method vocabulary (`am:`): `web-portal`,
  `rest-api`, `sparql-endpoint`, `bulk-download`, `cloud-object-storage`,
  `darwin-core-archive`, `rdf-dump`, `source-repository`, `aggregator-mirror`,
  `oai-pmh`, `sql-query`, `change-feed`.
- `dcterms:description` starting with **"How to get it:"** — concrete
  instructions (URL patterns, limits, predicates, caveats). Follow it.

## Workflow

1. **Find candidates.** Run the helper (needs `rdflib`):
   ```bash
   python3 scripts/fdp.py catalogs
   python3 scripts/fdp.py list --catalog gbif --type sparql-endpoint
   python3 scripts/fdp.py list --grep parquet
   python3 scripts/fdp.py show dist-live-qlever
   ```
   Without a shell, fetch the sub-catalog Turtle directly and read it.
2. **Pick the access method by the question:**
   | Need | Prefer |
   |---|---|
   | A few records, a lookup, name matching | `rest-api` |
   | Joins across taxa, places, literature, proteins | `sparql-endpoint` (QLever hosts GBIF, UniProt, OSM, Wikidata on one engine, so SERVICE joins stay fast) |
   | Counts or grids over millions of occurrences | GBIF `sql-query` or Parquet (`cloud-object-storage`) with DuckDB |
   | Reproducible, citable extract | GBIF download (DOI) or a dated snapshot dataset |
   | Whole resource offline | `bulk-download`, `rdf-dump`, `darwin-core-archive` |
3. **Read the distribution's "How to get it"** and its service's
   `dcat:endpointURL`. Use the endpoint URL (e.g. `https://qlever.dev/api/gbif`),
   not the UI page (`https://qlever.dev/gbif`), for programmatic queries.
4. **Run it.** One endpoint (stdlib only; POST, JSON results):
   ```bash
   python3 scripts/fdp.py sparql https://qlever.dev/api/gbif query.rq --limit-rows 20
   ```
   Always put a `LIMIT` in exploratory queries; the GBIF graph has billions of nodes.
   For metadata questions or several sources at once, use Comunica (next section).
5. **Report provenance:** name the catalog, dataset title, and `dcat:version` or
   issue date of what you used, plus the licence (`dcterms:license` / `dcterms:rights`).

## Comunica: SPARQL over the FDP itself, and federation

Needs Node.js 18+; `npx` fetches `@comunica/query-sparql` on first use.

- **Questions about the FDP** ("which endpoints serve UniProt?", "what is
  derived from what?", "which datasets are newer than X?"): query the metadata
  instead of reading Turtle by eye. The script reads the index's `ldp:contains`
  and hands every catalog file plus the access-method vocabulary to Comunica.
  ```bash
  python3 scripts/fdp.py metadata query.rq
  ```
- **Federation**: combine the FDP metadata, all endpoints of one catalog, and
  any other endpoint in one query. Comunica splits the query, fetches matching
  triples from each source and joins them locally.
  ```bash
  python3 scripts/fdp.py federate query.rq --source fdp --source catalog:flair-gg
  python3 scripts/fdp.py federate query.rq --source https://query.wikidata.org/sparql --source https://qlever.dev/api/gbif
  ```
  `catalog:<key>` expands to every SPARQL endpoint that catalog lists
  (keys: `inaturalist`, `gbif`, `bhl`, `plazi`, `uniprot`, `openstreetmap`,
  `geonames`, `flair-gg`).
- **When not to federate**: joins over GBIF, OSM, UniProt and Wikidata should
  stay inside QLever (`SERVICE` on the same instance). Comunica would pull
  bindings from billions of triples. Federate small endpoints (FLAIR-GG banks,
  Koetai BHL, the metadata) or very selective patterns, always with `LIMIT`.
- **For people**: the FDP website has the same engine in the browser at
  `https://koetai.github.io/biodiversity-fdp/#/query`, with example queries and
  permalinks (`#/query?q=…&s=fdp&s=<endpoint>`). Give the user such a link when
  they want to run or tweak a query themselves.

Metadata example (which catalog offers which SPARQL endpoint):
```sparql
PREFIX dcat: <http://www.w3.org/ns/dcat#>
PREFIX dcterms: <http://purl.org/dc/terms/>
SELECT ?catalogTitle ?endpoint WHERE {
  ?catalog a dcat:Catalog ; dcterms:title ?catalogTitle ;
           dcat:dataset/dcat:distribution ?d .
  ?d dcterms:type ?type ; dcat:accessService/dcat:endpointURL ?endpoint .
  FILTER(STRENDS(STR(?type), "#sparql-endpoint"))
}
```

## Things to keep in mind

- **Duplicates are intentional.** Provenance is preserved, not deduplicated:
  e.g. the iNaturalist research-grade subset appears under iNaturalist *and*
  in GBIF (API, Parquet, QLever). Don't count both when combining sources.
- **Licences differ per record.** GBIF live data mixes CC0, CC BY and CC BY-NC;
  the AWS Parquet snapshots exclude CC BY-NC. Check before redistributing.
- **Copies may lag.** QLever copies do not state their load date or release;
  treat them as "a recent copy". Use the native API or a dated snapshot when
  exact currency or reproducibility matters.
- **Endpoint health is noted in descriptions** (e.g. the Plazi SPARQL endpoint
  returned HTTP 500 when last checked — fall back to `treatments-rdf` on GitHub).
- **Example queries and shapes exist for some graphs** (Koetai BHL: `/examples`,
  `/shapes`, SPARQList, VoID). Read those before writing SPARQL from scratch.
- **FLAIR-GG**: six germplasm banks, each with its own FDP and RDF4J SPARQL
  repositories (`germplasm`, `location`, sometimes `administrative`). Query each
  bank, or use the Virtual Platform for federated lookups.
- **Network restrictions.** If the environment cannot reach an endpoint, don't
  invent results: give the user the ready-to-run query or API URL and the
  endpoint's web UI from the catalog.

## Example (GBIF on QLever, predicates as documented in the catalog)

```sparql
PREFIX dwc: <http://rs.tdwg.org/dwc/terms/>
PREFIX dwciri: <http://rs.tdwg.org/dwc/iri/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
SELECT ?occ ?taxonName ?wkt WHERE {
  ?occ a dwc:Occurrence ;
       dwciri:toTaxon ?taxon ;
       wdt:P625 ?wkt .
  ?taxon rdfs:label ?taxonName .
  FILTER(STRSTARTS(?taxonName, "Quercus robur"))
}
LIMIT 10
```
Check against the endpoint's own examples if it returns nothing; predicate
details can change between loads.
