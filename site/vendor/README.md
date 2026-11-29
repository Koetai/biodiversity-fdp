# Vendored Comunica

`comunica-browser.js` is a browser bundle of [`@comunica/query-sparql`](https://www.npmjs.com/package/@comunica/query-sparql)
(v5.5.1, MIT licence), exposing `window.Comunica.QueryEngine`. `query.js` loads it only when the SPARQL page is opened.

Rebuild or upgrade:

```bash
scripts/build-comunica.sh 5.5.1
```
