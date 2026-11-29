#!/usr/bin/env python3
"""Catalog-driven helper for Data Platter, the Koetai biodiversity FAIR Data Point.

The FDP catalog files are the single source of truth: this script reads them
at run time, so new catalogs, datasets and distributions show up without
changing the skill.

  python3 fdp.py catalogs
  python3 fdp.py list [--catalog gbif] [--type sparql-endpoint] [--grep parquet]
  python3 fdp.py show <distribution-or-dataset IRI or local name>
  python3 fdp.py sparql <endpoint-url> [query-file | -]  [--limit-rows 50]

With Comunica (Node.js; fetched on first use with npx):
  python3 fdp.py metadata [query-file | -]
      SPARQL over the index, every catalog file it lists (ldp:contains) and
      the access-method vocabulary, merged into one default graph.
  python3 fdp.py federate [query-file | -] --source fdp --source catalog:flair-gg
                          --source https://query.wikidata.org/sparql
      Federated query. fdp = the catalog files; catalog:<key> = every SPARQL
      endpoint that catalog lists; a URL = any SPARQL endpoint.

Needs rdflib for catalogs/list/show (pip install rdflib); `sparql` uses only
the standard library; metadata/federate need Node.js (npx).
"""
import argparse, json, shutil, subprocess, sys, urllib.parse, urllib.request

INDEX = ("https://raw.githubusercontent.com/Koetai/biodiversity-fdp/main/"
         "fdp/biodiversity-index/catalog.ttl")
MIRRORS = [("https://raw.githubusercontent.com/Koetai/biodiversity-fdp/main/",
            "https://koetai.github.io/biodiversity-fdp/")]
UA = "biodiversity-fdp-skill/1.0 (+https://koetai.github.io/biodiversity-fdp/)"


def fetch(url, accept="text/turtle", data=None, timeout=60):
    req = urllib.request.Request(url, data=data, headers={"Accept": accept, "User-Agent": UA})
    if data is not None:
        req.add_header("Content-Type", "application/x-www-form-urlencoded")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8")


def fetch_ttl(url):
    urls = [url] + [url.replace(a, b) for a, b in MIRRORS if a in url]
    last = None
    for u in urls:
        try:
            return fetch(u)
        except Exception as e:  # try the next mirror
            last = e
    raise SystemExit(f"Could not fetch {url}: {last}")


def load_graph():
    try:
        import rdflib
    except ImportError:
        raise SystemExit("rdflib missing: pip install rdflib  (add --break-system-packages if needed)")
    from rdflib.namespace import Namespace
    FDP = Namespace("https://w3id.org/fdp/fdp-o#")
    LDP = Namespace("http://www.w3.org/ns/ldp#")
    g = rdflib.Graph()
    g.parse(data=fetch_ttl(INDEX), format="turtle")
    files = {str(o).split("#")[0] for p in (LDP.contains, FDP.hasCatalog) for o in g.objects(None, p)}
    for f in sorted(files):
        g.parse(data=fetch_ttl(f), format="turtle", publicID=f)
    return g


def short(x):
    s = str(x)
    return s.rsplit("#", 1)[-1] if "#" in s else s.rstrip("/").rsplit("/", 1)[-1]


def catalog_key(cat):
    # .../fdp/gbif-fdp/catalog.ttl#catalog -> gbif
    return str(cat).split("/fdp/")[-1].split("/")[0].replace("-fdp", "")


def cmd_catalogs(g, a):
    from rdflib.namespace import DCAT, DCTERMS, RDF
    for cat in sorted(g.subjects(RDF.type, DCAT.Catalog), key=str):
        n = len(list(g.objects(cat, DCAT.dataset)))
        print(f"[{catalog_key(cat)}] {g.value(cat, DCTERMS.title)}  ({n} datasets)")
        print(f"    {g.value(cat, DCTERMS.description)}\n")


def iter_dists(g, a):
    from rdflib.namespace import DCAT, DCTERMS, RDF
    for cat in sorted(g.subjects(RDF.type, DCAT.Catalog), key=str):
        if a.catalog and a.catalog.lower() not in catalog_key(cat):
            continue
        for ds in g.objects(cat, DCAT.dataset):
            for d in g.objects(ds, DCAT.distribution):
                t = short(g.value(d, DCTERMS.type) or "")
                if a.type and a.type != t:
                    continue
                text = " ".join(str(g.value(x, DCTERMS.title)) + " " + str(g.value(x, DCTERMS.description)) for x in (ds, d))
                if a.grep and a.grep.lower() not in text.lower():
                    continue
                yield cat, ds, d, t


def endpoint_of(g, d):
    from rdflib.namespace import DCAT
    for svc in g.objects(d, DCAT.accessService):
        ep = g.value(svc, DCAT.endpointURL)
        if ep:
            return str(ep)
    return str(g.value(d, DCAT.downloadURL) or g.value(d, DCAT.accessURL) or "")


def cmd_list(g, a):
    from rdflib.namespace import DCTERMS
    for cat, ds, d, t in iter_dists(g, a):
        print(f"[{catalog_key(cat)}] {short(d)}  <{t}>  {g.value(d, DCTERMS.title)}")
        print(f"    dataset: {g.value(ds, DCTERMS.title)}")
        print(f"    access : {endpoint_of(g, d)}")


def cmd_show(g, a):
    from rdflib.namespace import DCAT
    hits = [s for s in set(g.subjects()) if str(s) == a.id or short(s) == a.id]
    if not hits:
        raise SystemExit(f"No resource matches {a.id!r}; use `list` to find names.")
    for s in hits:
        print(f"<{s}>")
        for p, o in sorted(g.predicate_objects(s), key=lambda po: str(po[0])):
            print(f"  {short(p)}: {o}")
        for svc in g.objects(s, DCAT.accessService):
            print(f"  -- service {short(svc)}")
            for p, o in g.predicate_objects(svc):
                print(f"     {short(p)}: {o}")
        print()


def cmd_sparql(a):
    q = read_query(a.query)
    body = urllib.parse.urlencode({"query": q}).encode()
    try:
        raw = fetch(a.endpoint, accept="application/sparql-results+json", data=body, timeout=a.timeout)
    except Exception as e:
        raise SystemExit(f"SPARQL request failed: {e}\n(If the network blocks this host, give the user the query and the endpoint UI instead.)")
    res = json.loads(raw)
    if "boolean" in res:
        print(res["boolean"]); return
    vars_ = res["head"]["vars"]; rows = res["results"]["bindings"]
    print("\t".join(vars_))
    for r in rows[: a.limit_rows]:
        print("\t".join(r.get(v, {}).get("value", "") for v in vars_))
    if len(rows) > a.limit_rows:
        print(f"... {len(rows) - a.limit_rows} more rows (raise --limit-rows or add LIMIT)", file=sys.stderr)


COMUNICA = ["npx", "--yes", "-p", "@comunica/query-sparql@5", "comunica-sparql"]
DCAT_ENDPOINTS = """PREFIX dcat: <http://www.w3.org/ns/dcat#>
PREFIX dcterms: <http://purl.org/dc/terms/>
SELECT DISTINCT ?catalog ?endpoint WHERE {
  ?catalog a dcat:Catalog ; dcat:dataset/dcat:distribution ?d .
  ?d dcterms:type ?type ; dcat:accessService/dcat:endpointURL ?endpoint .
  FILTER(STRENDS(STR(?type), "#sparql-endpoint"))
}"""


def comunica(sources, query, out="text/tab-separated-values", union=False, check=True):
    if not shutil.which("npx"):
        raise SystemExit("Node.js (npx) is needed for Comunica; install Node 18+ or use `sparql` per endpoint.")
    cmd = COMUNICA + sources + ["-q", query, "-t", out, "--httpTimeout", "60000"]
    if union:
        cmd.append("--unionDefaultGraph")
    r = subprocess.run(cmd, capture_output=True, text=True)
    if check and r.returncode:
        raise SystemExit(f"Comunica failed:\n{r.stderr.strip()[-2000:]}")
    return r.stdout


def catalog_files():
    """The index plus every file it lists with ldp:contains, read with Comunica itself."""
    q = "PREFIX ldp: <http://www.w3.org/ns/ldp#> SELECT DISTINCT ?f WHERE { ?s ldp:contains ?f }"
    rows = comunica([INDEX], q, out="application/sparql-results+json")
    files = [b["f"]["value"].split("#")[0] for b in json.loads(rows)["results"]["bindings"]]
    vocab = INDEX.rsplit("/", 2)[0] + "/vocab/access-methods.ttl"
    return [INDEX] + sorted(set(files)) + [vocab]


def read_query(path):
    return sys.stdin.read() if path in (None, "-") else open(path, encoding="utf-8").read()


def cmd_metadata(a):
    print(comunica(catalog_files(), read_query(a.query), union=True), end="")


def cmd_federate(a):
    files, sources = None, []
    for s in a.source:
        if s == "fdp":
            files = files or catalog_files(); sources += files
        elif s.startswith("catalog:"):
            files = files or catalog_files()
            key = s.split(":", 1)[1]
            res = json.loads(comunica(files, DCAT_ENDPOINTS, out="application/sparql-results+json"))
            eps = sorted({b["endpoint"]["value"] for b in res["results"]["bindings"] if f"/{key}" in b["catalog"]["value"]})
            if not eps:
                raise SystemExit(f"No SPARQL endpoints found for catalog {key!r}.")
            print(f"# {key}: {len(eps)} endpoints", file=sys.stderr)
            sources += [f"sparql@{e}" for e in eps]
        elif s.startswith(("http://", "https://")):
            sources.append(f"sparql@{s}")
        else:
            raise SystemExit(f"Unknown source {s!r}: use fdp, catalog:<key> or an endpoint URL.")
    print(comunica(sources, read_query(a.query), union="fdp" in a.source), end="")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("catalogs")
    l = sub.add_parser("list"); l.add_argument("--catalog"); l.add_argument("--type"); l.add_argument("--grep")
    s = sub.add_parser("show"); s.add_argument("id")
    q = sub.add_parser("sparql"); q.add_argument("endpoint"); q.add_argument("query", nargs="?")
    q.add_argument("--limit-rows", type=int, default=50); q.add_argument("--timeout", type=int, default=120)
    m = sub.add_parser("metadata"); m.add_argument("query", nargs="?")
    f = sub.add_parser("federate"); f.add_argument("query", nargs="?")
    f.add_argument("--source", action="append", required=True, help="fdp | catalog:<key> | endpoint URL (repeatable)")
    a = ap.parse_args()
    if a.cmd == "sparql":
        return cmd_sparql(a)
    if a.cmd in ("metadata", "federate"):
        return {"metadata": cmd_metadata, "federate": cmd_federate}[a.cmd](a)
    g = load_graph()
    {"catalogs": cmd_catalogs, "list": cmd_list, "show": cmd_show}[a.cmd](g, a)


if __name__ == "__main__":
    main()
